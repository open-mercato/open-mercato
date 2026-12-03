import type { CacheStrategy } from '@open-mercato/cache'
import { describeCacheSelection } from '@open-mercato/cache'
import { isCacheProviderError } from '@open-mercato/shared/lib/cache/providers'
import { describeKmsDriverSelection, isKmsDriverError, probeKmsDriverReadiness } from '@open-mercato/shared/lib/encryption/kms-driver'
import type { EntityManager } from '@mikro-orm/postgresql'
import { bootstrap } from '@/bootstrap-api'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

bootstrap()

export const dynamic = 'force-dynamic'

const HEALTHCHECK_TIMEOUT_MS = 1500
const HEALTHCHECK_CACHE_KEY = '__open_mercato_healthcheck__'

type HealthcheckDependencies = {
  createContainer: typeof createRequestContainer
  now: () => Date
  timeoutMs: number
  logger: Pick<Console, 'error'>
  cacheStrategy: () => string | undefined
  cacheProviderSelected: () => boolean
  kmsDriverSelected: () => boolean
  probeKmsDriver: () => Promise<void>
}

type HealthcheckProbe = {
  name: 'database' | 'redis' | 'cache' | 'kms'
  run: () => Promise<unknown>
}

function sanitizeCacheProviderFailure(error: unknown): Error {
  const code = isCacheProviderError(error) ? ` (${error.code})` : ''
  return new Error(`Cache provider healthcheck failed${code}`)
}

function isCacheProviderSelected(dependencies: HealthcheckDependencies): boolean {
  try {
    return dependencies.cacheProviderSelected()
  } catch (error) {
    throw sanitizeCacheProviderFailure(error)
  }
}

function sanitizeKmsDriverFailure(error: unknown): Error {
  const code = isKmsDriverError(error) ? ` (${error.code})` : ''
  return new Error(`KMS driver healthcheck failed${code}`)
}

function kmsDriverProbe(dependencies: HealthcheckDependencies): HealthcheckProbe | null {
  let selected: boolean
  try {
    selected = dependencies.kmsDriverSelected()
  } catch (error) {
    return { name: 'kms', run: () => Promise.reject(sanitizeKmsDriverFailure(error)) }
  }
  if (!selected) return null
  return {
    name: 'kms',
    run: async () => {
      try {
        await dependencies.probeKmsDriver()
      } catch (error) {
        throw sanitizeKmsDriverFailure(error)
      }
    },
  }
}

function resolveCacheProbeName(dependencies: HealthcheckDependencies): HealthcheckProbe['name'] {
  try {
    return dependencies.cacheProviderSelected() ? 'cache' : 'redis'
  } catch {
    return 'cache'
  }
}

async function probeCacheProvider(cache: CacheStrategy): Promise<void> {
  if (!cache.healthcheck) {
    throw new Error('Cache provider healthcheck is unavailable')
  }
  try {
    await cache.healthcheck()
  } catch (error) {
    throw sanitizeCacheProviderFailure(error)
  }
}

function withTimeout(probe: HealthcheckProbe, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${probe.name} healthcheck timed out`))
    }, timeoutMs)

    probe.run().then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function disposeHealthcheckContainer(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  logger: HealthcheckDependencies['logger'],
): Promise<void> {
  try {
    await container.dispose()
  } catch (error) {
    try {
      logger.error('[healthz] Scope cleanup failed', { error })
    } catch {}
    try {
      getTelemetryRuntime()?.reportError(error, { module: 'app', code: 'app.healthcheck_cleanup_failed' })
    } catch {}
  }
}

export function createHealthcheckHandler(
  overrides: Partial<HealthcheckDependencies> = {},
): () => Promise<Response> {
  const dependencies: HealthcheckDependencies = {
    createContainer: createRequestContainer,
    now: () => new Date(),
    timeoutMs: HEALTHCHECK_TIMEOUT_MS,
    logger: console,
    cacheStrategy: () => process.env.CACHE_STRATEGY,
    cacheProviderSelected: () => describeCacheSelection().kind === 'provider',
    kmsDriverSelected: () => describeKmsDriverSelection().kind === 'driver',
    probeKmsDriver: () => probeKmsDriverReadiness(),
    ...overrides,
  }

  async function healthcheck(): Promise<Response> {
    const timestamp = dependencies.now().toISOString()
    let container: Awaited<ReturnType<typeof createRequestContainer>> | undefined
    const operations: Promise<unknown>[] = []
    let pendingOperations = 0

    try {
      container = await dependencies.createContainer()
      const em = container.resolve<EntityManager>('em')
      const cache = container.resolve<CacheStrategy>('cache')
      const cacheProbeName = resolveCacheProbeName(dependencies)
      const probes: HealthcheckProbe[] = [
        {
          name: 'database',
          run: () => em.getConnection().execute('SELECT 1'),
        },
        {
          name: cacheProbeName,
          run: async () => {
            if (isCacheProviderSelected(dependencies)) {
              await probeCacheProvider(cache)
              return
            }
            if (dependencies.cacheStrategy() === 'redis') {
              if (!cache.healthcheck) {
                throw new Error('Redis cache healthcheck is unavailable')
              }
              await cache.healthcheck()
              return
            }
            await cache.has(HEALTHCHECK_CACHE_KEY)
          },
        },
      ]
      const kmsProbe = kmsDriverProbe(dependencies)
      if (kmsProbe) probes.push(kmsProbe)

      const results = await Promise.allSettled(
        probes.map((probe) => {
          pendingOperations += 1
          const operation = Promise.resolve().then(probe.run).finally(() => { pendingOperations -= 1 })
          operations.push(operation)
          return withTimeout({ ...probe, run: () => operation }, dependencies.timeoutMs)
        }),
      )
      const failed = results
        .map((result, index) => ({ result, probe: probes[index] }))
        .filter((entry) => entry.result.status === 'rejected')

      if (failed.length === 0) {
        return Response.json({ status: 'ok', ts: timestamp })
      }

      for (const entry of failed) {
        dependencies.logger.error('[healthz] Infrastructure probe failed', {
          component: entry.probe.name,
          error: entry.result.status === 'rejected'
            ? entry.result.reason instanceof Error
              ? entry.result.reason.message
              : String(entry.result.reason)
            : 'unknown',
        })
      }
    } catch (error: unknown) {
      dependencies.logger.error('[healthz] Healthcheck setup failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      if (container) {
        const ownedContainer = container
        const dispose = () => disposeHealthcheckContainer(ownedContainer, dependencies.logger)
        if (pendingOperations === 0) await dispose()
        else void Promise.allSettled(operations).then(dispose)
      }
    }

    return Response.json(
      { status: 'degraded', ts: timestamp },
      { status: 503 },
    )
  }

  return () => runInRequestScope(healthcheck)
}

export const GET = createHealthcheckHandler()
