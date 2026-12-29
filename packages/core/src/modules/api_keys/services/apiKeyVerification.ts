import { createHmac, randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { compare } from 'bcryptjs'
import { ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'

export type ApiKeyVerificationLane = 'api_key' | 'oauth'

export type VerifyApiKeyOptions = {
  lane?: ApiKeyVerificationLane
  partitionKey?: string
  tenantId?: string | null
}

export type CreateApiKeyVerifierOptions = {
  bucketCount?: number
  tenantBucketCount?: number
  partitionSeed?: Buffer
}

type DebtBudgetConfig = {
  maxConcurrent: number
  burstAllowanceMs: number
  minRecoveryMs: number
  recoveryMultiplier: number
}

type LaneConfig = {
  bucketMinRecoveryMs: number
  bucketRecoveryMultiplier: number
  tenant: DebtBudgetConfig | null
  lane: DebtBudgetConfig
}

type LaneState = {
  config: LaneConfig
  activeCount: number
  debtUntil: number
  bucketActive: Uint8Array
  bucketNextAllowedAt: Float64Array
  tenantActive: Uint8Array | null
  tenantDebtUntil: Float64Array | null
}

const BCRYPT_HASH_PATTERN = /^\$2[aby]\$(0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}$/
const MIN_RECOVERY_MS = 250
const RECOVERY_MULTIPLIER = 3
const LANE_RECOVERY_MULTIPLIER = 1
const ACTIVE_RETRY_AFTER_MS = 1000
const DEFAULT_BUCKET_COUNT = 1024
const SHARED_NO_TENANT_KEY = 'global'

const LANE_CONFIGS: Record<ApiKeyVerificationLane, LaneConfig> = {
  api_key: {
    bucketMinRecoveryMs: MIN_RECOVERY_MS,
    bucketRecoveryMultiplier: RECOVERY_MULTIPLIER,
    tenant: {
      maxConcurrent: 2,
      burstAllowanceMs: MIN_RECOVERY_MS * 3,
      minRecoveryMs: MIN_RECOVERY_MS,
      recoveryMultiplier: RECOVERY_MULTIPLIER,
    },
    lane: {
      maxConcurrent: 4,
      burstAllowanceMs: MIN_RECOVERY_MS * 9,
      minRecoveryMs: MIN_RECOVERY_MS,
      recoveryMultiplier: LANE_RECOVERY_MULTIPLIER,
    },
  },
  oauth: {
    bucketMinRecoveryMs: MIN_RECOVERY_MS,
    bucketRecoveryMultiplier: RECOVERY_MULTIPLIER,
    tenant: null,
    lane: {
      maxConcurrent: 2,
      burstAllowanceMs: MIN_RECOVERY_MS,
      minRecoveryMs: MIN_RECOVERY_MS,
      recoveryMultiplier: RECOVERY_MULTIPLIER,
    },
  },
}

function normalizeBucketCount(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

function createLaneState(config: LaneConfig, bucketCount: number, tenantBucketCount: number): LaneState {
  return {
    config,
    activeCount: 0,
    debtUntil: 0,
    bucketActive: new Uint8Array(bucketCount),
    bucketNextAllowedAt: new Float64Array(bucketCount),
    tenantActive: config.tenant ? new Uint8Array(tenantBucketCount) : null,
    tenantDebtUntil: config.tenant ? new Float64Array(tenantBucketCount) : null,
  }
}

function resolveBucketIndex(seed: Buffer, scope: string, key: string, bucketCount: number): number {
  const digest = createHmac('sha256', seed)
    .update(scope)
    .update('\0')
    .update(key)
    .digest()
  return digest.readUInt32BE(0) % bucketCount
}

function resolveTenantPartitionKey(tenantId?: string | null): string {
  const normalized = typeof tenantId === 'string' ? tenantId.trim().toLowerCase() : ''
  return normalized.length > 0 ? `tenant:${normalized}` : SHARED_NO_TENANT_KEY
}

export function createApiKeyVerifier(options: CreateApiKeyVerifierOptions = {}) {
  const bucketCount = normalizeBucketCount(options.bucketCount, DEFAULT_BUCKET_COUNT)
  const tenantBucketCount = normalizeBucketCount(options.tenantBucketCount, bucketCount)
  const partitionSeed = options.partitionSeed ?? randomBytes(16)
  const lanes: Record<ApiKeyVerificationLane, LaneState> = {
    api_key: createLaneState(LANE_CONFIGS.api_key, bucketCount, tenantBucketCount),
    oauth: createLaneState(LANE_CONFIGS.oauth, bucketCount, tenantBucketCount),
  }

  return async function verifyApiKeyHashWithLimiter(
    secret: string,
    keyHash: string,
    verifyOptions?: VerifyApiKeyOptions,
  ): Promise<boolean> {
    if (!BCRYPT_HASH_PATTERN.test(keyHash)) return false

    const laneName: ApiKeyVerificationLane = verifyOptions?.lane === 'oauth' ? 'oauth' : 'api_key'
    const lane = lanes[laneName]
    const partitionKey = verifyOptions?.partitionKey && verifyOptions.partitionKey.length > 0
      ? verifyOptions.partitionKey
      : keyHash
    const bucket = resolveBucketIndex(partitionSeed, laneName, partitionKey, bucketCount)
    const tenantConfig = lane.config.tenant
    const tenantBucket = tenantConfig && lane.tenantActive && lane.tenantDebtUntil
      ? resolveBucketIndex(
          partitionSeed,
          `${laneName}:tenant`,
          resolveTenantPartitionKey(verifyOptions?.tenantId),
          tenantBucketCount,
        )
      : null

    const startedAt = performance.now()
    if (lane.bucketActive[bucket] === 1 || startedAt < lane.bucketNextAllowedAt[bucket]) {
      const retryAfterMs = lane.bucketActive[bucket] === 1
        ? ACTIVE_RETRY_AFTER_MS
        : lane.bucketNextAllowedAt[bucket] - startedAt
      throw new ApiKeyVerificationRateLimitError(retryAfterMs)
    }

    if (tenantBucket !== null && tenantConfig && lane.tenantActive && lane.tenantDebtUntil) {
      const tenantActiveCount = lane.tenantActive[tenantBucket]
      if (tenantActiveCount >= tenantConfig.maxConcurrent) {
        throw new ApiKeyVerificationRateLimitError(ACTIVE_RETRY_AFTER_MS)
      }
      const projectedTenantDebtMs =
        Math.max(0, lane.tenantDebtUntil[tenantBucket] - startedAt)
        + tenantActiveCount * tenantConfig.minRecoveryMs
      if (projectedTenantDebtMs > tenantConfig.burstAllowanceMs) {
        throw new ApiKeyVerificationRateLimitError(projectedTenantDebtMs - tenantConfig.burstAllowanceMs)
      }
    }

    if (lane.activeCount >= lane.config.lane.maxConcurrent) {
      throw new ApiKeyVerificationRateLimitError(ACTIVE_RETRY_AFTER_MS)
    }

    const projectedLaneDebtMs =
      Math.max(0, lane.debtUntil - startedAt)
      + lane.activeCount * lane.config.lane.minRecoveryMs
    if (projectedLaneDebtMs > lane.config.lane.burstAllowanceMs) {
      throw new ApiKeyVerificationRateLimitError(projectedLaneDebtMs - lane.config.lane.burstAllowanceMs)
    }

    lane.bucketActive[bucket] = 1
    if (tenantBucket !== null && lane.tenantActive) {
      lane.tenantActive[tenantBucket] += 1
    }
    lane.activeCount += 1
    try {
      return await compare(secret, keyHash)
    } finally {
      const finishedAt = performance.now()
      const durationMs = Math.max(0, finishedAt - startedAt)
      const bucketRecoveryMs = Math.max(
        lane.config.bucketMinRecoveryMs,
        durationMs * lane.config.bucketRecoveryMultiplier,
      )
      lane.bucketNextAllowedAt[bucket] = finishedAt + bucketRecoveryMs
      if (tenantBucket !== null && tenantConfig && lane.tenantActive && lane.tenantDebtUntil) {
        const tenantRecoveryMs = Math.max(
          tenantConfig.minRecoveryMs,
          durationMs * tenantConfig.recoveryMultiplier,
        )
        lane.tenantDebtUntil[tenantBucket] =
          Math.max(startedAt, lane.tenantDebtUntil[tenantBucket]) + durationMs + tenantRecoveryMs
        lane.tenantActive[tenantBucket] = Math.max(0, lane.tenantActive[tenantBucket] - 1)
      }
      const laneRecoveryMs = Math.max(
        lane.config.lane.minRecoveryMs,
        durationMs * lane.config.lane.recoveryMultiplier,
      )
      lane.debtUntil = Math.max(startedAt, lane.debtUntil) + durationMs + laneRecoveryMs
      lane.bucketActive[bucket] = 0
      lane.activeCount = Math.max(0, lane.activeCount - 1)
    }
  }
}

const defaultApiKeyVerifier = createApiKeyVerifier()

export async function verifyApiKeyHash(
  secret: string,
  keyHash: string,
  options?: VerifyApiKeyOptions,
): Promise<boolean> {
  return defaultApiKeyVerifier(secret, keyHash, options)
}
