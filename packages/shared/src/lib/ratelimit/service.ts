import {
  createMemoryRateLimiter,
  RateLimiterRes,
  type RateLimiterMemory,
} from '@open-mercato/rate-limit-provider-memory'
import {
  createRedisRateLimiter,
  createRedisRateLimiterClient,
  type RateLimiterRedis,
  type RedisRateLimitClient,
} from '@open-mercato/rate-limit-provider-redis'
import { createLogger } from '../logger'
import { parseRedisUrl } from '../redis/connection'
import {
  hasTelemetryMetricConsumer,
  hasTelemetryRateLimitObserver,
  recordTelemetryRateLimitEvent,
  reportTelemetryError,
} from '../telemetry/runtime'
import { getRateLimitRequestTelemetryContext } from './telemetryContext'
import {
  deriveOpaqueRateLimitBucketKey,
  normalizeRateLimitConfig,
  resolveRateLimitDigestKey,
  scrubRateLimitSecrets,
  type RateLimitProviderPlacement,
  type RateLimitStore,
  type RateLimitStoreDecision,
} from './provider'
import type { RateLimitConfig, RateLimitResult, RateLimitGlobalConfig } from './types'

const logger = createLogger('ratelimit')

export type RateLimiterServiceOptions = {
  store?: RateLimitStore
  providerId?: string
  placement?: RateLimitProviderPlacement
  namespace?: string
  digestKey?: string
  /** Whether `destroy()` should close `store` (default: `true`; set `false` when process shutdown owns lifecycle). */
  ownsStore?: boolean
}

export class RateLimiterService {
  private globalConfig: RateLimitGlobalConfig
  private limiters = new Map<string, RateLimiterMemory | RateLimiterRedis>()
  private insuranceLimiters = new Map<string, RateLimiterMemory>()
  private redisClient: RedisRateLimitClient | null = null
  private externalStore: RateLimitStore | null = null
  private ownsExternalStore = true
  private externalProviderId: string | null = null
  private externalNamespace: string | null = null
  private externalDigestKey: string | null = null

  readonly trustProxyDepth: number
  readonly sharedEnabled: boolean
  readonly strategyLabel: string

  constructor(globalConfig: RateLimitGlobalConfig, options: RateLimiterServiceOptions = {}) {
    this.globalConfig = globalConfig
    this.trustProxyDepth = globalConfig.trustProxyDepth ?? 0

    if (options.store) {
      this.externalStore = options.store
      this.ownsExternalStore = options.ownsStore ?? true
      this.externalProviderId = options.providerId ?? globalConfig.providerId ?? 'provider:custom'
      this.strategyLabel = this.externalProviderId.startsWith('provider:')
        ? this.externalProviderId
        : `provider:${this.externalProviderId}`
      this.externalNamespace = options.namespace ?? globalConfig.namespace ?? 'default'
      this.externalDigestKey = options.digestKey ?? resolveRateLimitDigestKey(this.externalNamespace).key
      const placement = options.placement ?? 'shared'
      this.sharedEnabled = globalConfig.enabled && placement === 'shared'
    } else {
      this.strategyLabel = globalConfig.strategy
      this.sharedEnabled = globalConfig.enabled && globalConfig.strategy === 'redis' && !!globalConfig.redisUrl
    }
  }

  async initialize(): Promise<void> {
    if (this.externalStore) return
    if (this.globalConfig.strategy === 'redis' && this.globalConfig.redisUrl) {
      this.redisClient = await createRedisRateLimiterClient({
        connectionOptions: parseRedisUrl(this.globalConfig.redisUrl) as Record<string, unknown>,
        onError: () => {
          reportTelemetryError(new Error('[internal] Rate limiter Redis connection error'), {
            module: 'ratelimit',
            code: 'ratelimit.redis_connection_error',
          })
        },
      })
    }
  }

  async consume(key: string, config: RateLimitConfig): Promise<RateLimitResult> {
    if (this.externalStore) {
      if (!this.globalConfig.enabled) {
        return this.disabledResult(config)
      }
      if (config.requireShared && !this.sharedEnabled) {
        return this.degradedResult(config)
      }
      const bucketKey = this.deriveStoreBucketKey(key, config)
      const limit = normalizeRateLimitConfig(config)
      try {
        const decision = await this.externalStore.consume(bucketKey, limit, 1)
        return this.fromStoreDecision(decision)
      } catch (error) {
        this.recordProviderFailure('consume', config, error)
        if (config.requireShared) {
          return this.degradedResult(config)
        }
        const fallbackResult = await this.consumeWithLocalInsurance(key, config)
        if (!fallbackResult.degraded) {
          this.emitFailOpenDegraded(key, config, 'external_store_fallback')
        }
        return fallbackResult
      }
    }

    if (config.requireShared && (!this.sharedEnabled || !this.redisClient)) return this.degradedResult(config)
    if (!this.globalConfig.enabled) {
      return this.disabledResult(config)
    }

    const limiter = this.getOrCreateLimiter(config)

    try {
      const res = await limiter.consume(key, 1)
      return this.toResult(res, true)
    } catch (error) {
      if (error instanceof RateLimiterRes) {
        return this.toResult(error, false)
      }
      logger.error('Rate limiter unavailable, request was not counted', {
        ...(config.requireShared ? {} : { err: error }),
        keyPrefix: config.keyPrefix,
        strategy: this.globalConfig.strategy,
      })
      return this.degradedResult(config)
    }
  }

  async get(key: string, config: RateLimitConfig): Promise<RateLimitResult | null> {
    if (!this.globalConfig.enabled) return null

    if (this.externalStore) {
      const bucketKey = this.deriveStoreBucketKey(key, config)
      const limit = normalizeRateLimitConfig(config)
      const decision = await this.externalStore.get(bucketKey, limit)
      return decision ? this.fromStoreDecision(decision) : null
    }

    const limiter = this.getOrCreateLimiter(config)
    const res = await limiter.get(key)
    return res ? this.toResult(res, res.remainingPoints > 0) : null
  }

  async delete(key: string, config: RateLimitConfig): Promise<void> {
    if (!this.globalConfig.enabled) return
    const cacheKey = this.configCacheKey(config)
    if (this.externalStore) {
      const bucketKey = this.deriveStoreBucketKey(key, config)
      const insurance = this.insuranceLimiters.get(cacheKey)
      let storeError: unknown = null
      try {
        await this.externalStore.delete(bucketKey)
      } catch (error) {
        this.recordProviderFailure('delete', config, error)
        storeError = error
      }
      if (insurance && !config.requireShared) {
        await insurance.delete(key)
        return
      }
      if (storeError) {
        throw storeError
      }
      return
    }
    const limiter = this.getOrCreateLimiter(config)
    await limiter.delete(key)
    const insurance = !config.requireShared ? this.insuranceLimiters.get(cacheKey) : undefined
    if (insurance) {
      await insurance.delete(key)
    }
  }

  async penalty(key: string, points: number, config: RateLimitConfig): Promise<RateLimitResult> {
    if (!this.globalConfig.enabled) {
      return this.disabledResult(config)
    }
    if (this.externalStore) {
      const bucketKey = this.deriveStoreBucketKey(key, config)
      const limit = normalizeRateLimitConfig(config)
      const decision = await this.externalStore.penalty(bucketKey, points, limit)
      return this.fromStoreDecision(decision)
    }
    const limiter = this.getOrCreateLimiter(config)
    const res = await limiter.penalty(key, points)
    return this.toResult(res, res.remainingPoints > 0)
  }

  async reward(key: string, points: number, config: RateLimitConfig): Promise<RateLimitResult> {
    if (!this.globalConfig.enabled) {
      return this.disabledResult(config)
    }
    if (this.externalStore) {
      const bucketKey = this.deriveStoreBucketKey(key, config)
      const limit = normalizeRateLimitConfig(config)
      const decision = await this.externalStore.reward(bucketKey, points, limit)
      return this.fromStoreDecision({ ...decision, allowed: true })
    }
    const limiter = this.getOrCreateLimiter(config)
    let res = await limiter.reward(key, points)
    if (res.consumedPoints < 0) res = await limiter.penalty(key, Math.min(points, -res.consumedPoints))
    return this.toResult(res, true)
  }

  async block(key: string, durationSec: number, config: RateLimitConfig): Promise<void> {
    if (!this.globalConfig.enabled) return
    if (this.externalStore) {
      const bucketKey = this.deriveStoreBucketKey(key, config)
      const limit = normalizeRateLimitConfig(config)
      await this.externalStore.block(bucketKey, durationSec, limit)
      return
    }
    const limiter = this.getOrCreateLimiter(config)
    await limiter.block(key, durationSec)
  }

  async healthcheck(): Promise<{ ok: boolean; latencyMs?: number; detail?: string }> {
    if (!this.globalConfig.enabled) {
      return { ok: true, detail: 'disabled' }
    }
    if (this.externalStore) {
      try {
        return await this.externalStore.healthcheck()
      } catch (error) {
        const sanitized = scrubRateLimitSecrets(error instanceof Error ? error.message : String(error))
        logger.error('Rate limiter provider healthcheck failed', {
          providerId: this.externalProviderId,
          detail: sanitized,
        })
        reportTelemetryError(new Error('[internal] Rate limiter provider healthcheck failed'), {
          module: 'ratelimit',
          code: 'ratelimit.healthcheck_failed',
        })
        return { ok: false, detail: 'unavailable' }
      }
    }
    if (this.globalConfig.strategy === 'redis') {
      return { ok: this.redisClient !== null, detail: this.redisClient ? 'redis' : 'redis_not_initialized' }
    }
    return { ok: true, detail: 'memory' }
  }

  async destroy(): Promise<void> {
    if (this.externalStore) {
      const store = this.externalStore
      const shouldClose = this.ownsExternalStore
      this.externalStore = null
      if (shouldClose) {
        await store.close()
      }
    }
    if (this.redisClient) {
      this.redisClient.disconnect()
      this.redisClient = null
    }
    this.limiters.clear()
    this.insuranceLimiters.clear()
  }

  private deriveStoreBucketKey(key: string, config: RateLimitConfig): string {
    const logicalPrefix = [this.globalConfig.keyPrefix, config.keyPrefix].filter(Boolean).join(':')
    return deriveOpaqueRateLimitBucketKey({
      namespace: this.externalNamespace ?? 'default',
      digestKey: this.externalDigestKey ?? '',
      keyPrefix: logicalPrefix,
      key,
    })
  }

  private fromStoreDecision(decision: RateLimitStoreDecision): RateLimitResult {
    return {
      allowed: decision.allowed,
      remainingPoints: Math.max(decision.remainingPoints, 0),
      msBeforeNext: decision.msBeforeNext,
      consumedPoints: decision.consumedPoints,
    }
  }

  private recordProviderFailure(op: string, config: RateLimitConfig, error: unknown): void {
    const sanitized = scrubRateLimitSecrets(error instanceof Error ? error.message : String(error))
    logger.error('Rate limiter unavailable, request was not counted', {
      keyPrefix: config.keyPrefix,
      providerId: this.externalProviderId,
      op,
      detail: sanitized,
    })
    reportTelemetryError(new Error(`[internal] Rate limiter provider ${op} failed`), {
      module: 'ratelimit',
      code: 'ratelimit.provider_unavailable',
    })
  }

  private async consumeWithLocalInsurance(key: string, config: RateLimitConfig): Promise<RateLimitResult> {
    const cacheKey = this.configCacheKey(config)
    let insurance = this.insuranceLimiters.get(cacheKey)
    if (!insurance) {
      const prefix = [this.globalConfig.keyPrefix, config.keyPrefix].filter(Boolean).join(':')
      insurance = createMemoryRateLimiter({
        keyPrefix: prefix,
        points: config.points,
        duration: config.duration,
        blockDuration: config.blockDuration ?? 0,
      })
      this.insuranceLimiters.set(cacheKey, insurance)
    }

    try {
      const res = await insurance.consume(key, 1)
      return this.toResult(res, true)
    } catch (error) {
      if (error instanceof RateLimiterRes) {
        return this.toResult(error, false)
      }
      return this.degradedResult(config)
    }
  }

  private emitFailOpenDegraded(clientKey: string, config: RateLimitConfig, reason: string): void {
    const active =
      (typeof hasTelemetryRateLimitObserver === 'function' && hasTelemetryRateLimitObserver())
      || (typeof hasTelemetryMetricConsumer === 'function' && hasTelemetryMetricConsumer())
    if (!active || typeof recordTelemetryRateLimitEvent !== 'function') return
    const ctx = getRateLimitRequestTelemetryContext()
    if (ctx?.skipApm) return
    recordTelemetryRateLimitEvent({
      outcome: 'fail_open_degraded',
      source: 'store',
      policyKey: config.keyPrefix?.trim() || 'default',
      providerId: this.strategyLabel,
      route: ctx?.route ?? '<unscoped>',
      method: ctx?.method ?? 'UNKNOWN',
      moduleId: ctx?.moduleId,
      tenantId: ctx?.tenantId ?? null,
      organizationId: ctx?.organizationId ?? null,
      clientKey,
      reason,
    })
  }

  private disabledResult(config: RateLimitConfig): RateLimitResult {
    return { allowed: true, remainingPoints: config.points, msBeforeNext: 0, consumedPoints: 0 }
  }

  private degradedResult(config: RateLimitConfig): RateLimitResult {
    return { ...this.disabledResult(config), degraded: true }
  }

  private configCacheKey(config: RateLimitConfig): string {
    return `${config.keyPrefix ?? 'default'}:${config.points}:${config.duration}:${config.blockDuration ?? 0}:${!!config.requireShared}`
  }

  private getOrCreateLimiter(config: RateLimitConfig): RateLimiterMemory | RateLimiterRedis {
    const cacheKey = this.configCacheKey(config)

    let limiter = this.limiters.get(cacheKey)
    if (limiter) return limiter

    const prefix = [this.globalConfig.keyPrefix, config.keyPrefix].filter(Boolean).join(':')

    const baseOpts = {
      keyPrefix: prefix,
      points: config.points,
      duration: config.duration,
      blockDuration: config.blockDuration ?? 0,
    }

    if (this.globalConfig.strategy === 'redis' && this.redisClient) {
      const insuranceLimiter = config.requireShared ? undefined : createMemoryRateLimiter(baseOpts)
      if (insuranceLimiter) {
        const originalConsume = insuranceLimiter.consume.bind(insuranceLimiter)
        insuranceLimiter.consume = ((
          insuranceKey: string | number,
          pointsToConsume?: number,
          options?: Record<string, unknown>,
        ) => {
          const emitDegraded = () => {
            this.emitFailOpenDegraded(String(insuranceKey), config, 'redis_insurance_fallback')
          }
          return originalConsume(insuranceKey, pointsToConsume, options).then(
            (res) => {
              emitDegraded()
              return res
            },
            (err: unknown) => {
              if (err instanceof RateLimiterRes) {
                emitDegraded()
              }
              throw err
            },
          )
        }) as RateLimiterMemory['consume']
        this.insuranceLimiters.set(cacheKey, insuranceLimiter)
      }
      limiter = createRedisRateLimiter({
        ...baseOpts,
        storeClient: this.redisClient,
        ...(insuranceLimiter ? { insuranceLimiter } : {}),
        rejectIfRedisNotReady: !!config.requireShared,
      })
    } else {
      limiter = createMemoryRateLimiter(baseOpts)
    }

    this.limiters.set(cacheKey, limiter)
    return limiter
  }

  private toResult(res: RateLimiterRes, allowed: boolean): RateLimitResult {
    return {
      allowed,
      remainingPoints: Math.max(res.remainingPoints, 0),
      msBeforeNext: res.msBeforeNext,
      consumedPoints: res.consumedPoints,
    }
  }
}
