import {
  runRateLimitStoreConformanceSuite,
  type RateLimitConformanceSummary,
} from '@open-mercato/shared/lib/ratelimit/conformance'
import {
  scrubRateLimitSecrets,
  type RateLimitStore,
} from '@open-mercato/shared/lib/ratelimit/provider'
import type { OfficialEnterpriseRateLimitProviderId } from '../src/enterprise'

export type LiveProfileStatus = 'passed' | 'failed' | 'blocked'

export type RedactedLiveQualificationRecord = {
  providerId: OfficialEnterpriseRateLimitProviderId
  profileId: string
  packageVersion: string
  engineVersion: string
  verifiedAt: string
  runnerRef: string
  status: LiveProfileStatus
  conformance?: Pick<RateLimitConformanceSummary, 'passed' | 'failed'>
  reason?: string
}

/**
 * Execute the shared v1 rate-limit conformance suite against a live non-production
 * cloud sandbox and return a strictly redacted evidence record.
 * Missing credentials or unreachable sandboxes MUST record `blocked` (never `passed`).
 */
export async function runLiveSandboxQualification(input: {
  providerId: OfficialEnterpriseRateLimitProviderId
  profileId: string
  packageVersion: string
  engineVersion: string
  runnerRef?: string
  createStore?: () => Promise<RateLimitStore>
  blockedReason?: string
}): Promise<RedactedLiveQualificationRecord> {
  const base = {
    providerId: input.providerId,
    profileId: input.profileId,
    packageVersion: input.packageVersion,
    engineVersion: input.engineVersion,
    verifiedAt: new Date().toISOString(),
    runnerRef: input.runnerRef ?? 'local-manual',
  }

  if (input.blockedReason || !input.createStore) {
    return {
      ...base,
      status: 'blocked',
      reason: scrubRateLimitSecrets(
        input.blockedReason ?? 'Authorized non-production cloud sandbox credentials not supplied',
      ),
    }
  }

  let store: RateLimitStore | null = null
  try {
    store = await input.createStore()
    const summary = await runRateLimitStoreConformanceSuite(store)
    return {
      ...base,
      status: summary.failed === 0 ? 'passed' : 'failed',
      conformance: { passed: summary.passed, failed: summary.failed },
      ...(summary.failed > 0
        ? {
          reason: scrubRateLimitSecrets(
            summary.cases
              .filter((c) => !c.passed)
              .map((c) => `${c.name}: ${c.error ?? 'failed'}`)
              .join('; '),
          ),
        }
        : {}),
    }
  } catch (error) {
    return {
      ...base,
      status: 'failed',
      reason: scrubRateLimitSecrets(error instanceof Error ? error.message : String(error)),
    }
  } finally {
    if (store) {
      await store.close().catch(() => {})
    }
  }
}
