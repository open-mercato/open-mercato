import { createHmac, randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { compare } from 'bcryptjs'
import { ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'

export type ApiKeyVerificationLane = 'api_key' | 'oauth'

export type VerifyApiKeyOptions = {
  lane?: ApiKeyVerificationLane
  partitionKey?: string
}

export type CreateApiKeyVerifierOptions = {
  bucketCount?: number
  partitionSeed?: Buffer
}

type LaneConfig = {
  maxConcurrent: number
  burstAllowanceMs: number
  minRecoveryMs: number
  recoveryMultiplier: number
}

type LaneState = {
  config: LaneConfig
  activeCount: number
  debtUntil: number
  bucketActive: Uint8Array
  bucketNextAllowedAt: Float64Array
}

const BCRYPT_HASH_PATTERN = /^\$2[aby]\$(0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}$/
const MIN_RECOVERY_MS = 250
const RECOVERY_MULTIPLIER = 3
const ACTIVE_RETRY_AFTER_MS = 1000
const DEFAULT_BUCKET_COUNT = 1024

const LANE_CONFIGS: Record<ApiKeyVerificationLane, LaneConfig> = {
  api_key: {
    maxConcurrent: 4,
    burstAllowanceMs: MIN_RECOVERY_MS * 3,
    minRecoveryMs: MIN_RECOVERY_MS,
    recoveryMultiplier: RECOVERY_MULTIPLIER,
  },
  oauth: {
    maxConcurrent: 2,
    burstAllowanceMs: MIN_RECOVERY_MS,
    minRecoveryMs: MIN_RECOVERY_MS,
    recoveryMultiplier: RECOVERY_MULTIPLIER,
  },
}

function createLaneState(config: LaneConfig, bucketCount: number): LaneState {
  return {
    config,
    activeCount: 0,
    debtUntil: 0,
    bucketActive: new Uint8Array(bucketCount),
    bucketNextAllowedAt: new Float64Array(bucketCount),
  }
}

function resolveBucketIndex(seed: Buffer, laneName: ApiKeyVerificationLane, partitionKey: string, bucketCount: number): number {
  const digest = createHmac('sha256', seed)
    .update(laneName)
    .update('\0')
    .update(partitionKey)
    .digest()
  return digest.readUInt32BE(0) % bucketCount
}

export function createApiKeyVerifier(options: CreateApiKeyVerifierOptions = {}) {
  const bucketCount = Math.max(1, Math.floor(options.bucketCount ?? DEFAULT_BUCKET_COUNT))
  const partitionSeed = options.partitionSeed ?? randomBytes(16)
  const lanes: Record<ApiKeyVerificationLane, LaneState> = {
    api_key: createLaneState(LANE_CONFIGS.api_key, bucketCount),
    oauth: createLaneState(LANE_CONFIGS.oauth, bucketCount),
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

    const startedAt = performance.now()
    if (lane.bucketActive[bucket] === 1 || startedAt < lane.bucketNextAllowedAt[bucket]) {
      const retryAfterMs = lane.bucketActive[bucket] === 1
        ? ACTIVE_RETRY_AFTER_MS
        : lane.bucketNextAllowedAt[bucket] - startedAt
      throw new ApiKeyVerificationRateLimitError(retryAfterMs)
    }

    if (lane.activeCount >= lane.config.maxConcurrent) {
      throw new ApiKeyVerificationRateLimitError(ACTIVE_RETRY_AFTER_MS)
    }

    const projectedDebtMs = Math.max(0, lane.debtUntil - startedAt) + lane.activeCount * lane.config.minRecoveryMs
    if (projectedDebtMs > lane.config.burstAllowanceMs) {
      throw new ApiKeyVerificationRateLimitError(projectedDebtMs - lane.config.burstAllowanceMs)
    }

    lane.bucketActive[bucket] = 1
    lane.activeCount += 1
    try {
      return await compare(secret, keyHash)
    } finally {
      const finishedAt = performance.now()
      const durationMs = Math.max(0, finishedAt - startedAt)
      const recoveryMs = Math.max(lane.config.minRecoveryMs, durationMs * lane.config.recoveryMultiplier)
      lane.bucketNextAllowedAt[bucket] = finishedAt + recoveryMs
      lane.debtUntil = Math.max(startedAt, lane.debtUntil) + durationMs + recoveryMs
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
