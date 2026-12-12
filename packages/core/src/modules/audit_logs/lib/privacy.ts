import type {
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyErasureRecordRef,
  PrivacyHandler,
  PrivacyPostEraseContext,
  PrivacyPostEraseHandler,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import type { ActionLogService } from '../services/actionLogService'

const UNDOING_RETRY_ATTEMPTS = 3
const UNDOING_RETRY_DELAY_MS = 100

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizePendingRefs(
  refs: ReadonlyArray<{ entityType: string; recordId: string; organizationId?: string | null }>,
): PrivacyErasureRecordRef[] {
  const seen = new Map<string, PrivacyErasureRecordRef>()
  for (const ref of refs) {
    const orgId = ref.organizationId ?? null
    const key = `${ref.entityType}\0${ref.recordId}\0${orgId ?? ''}`
    if (!seen.has(key)) {
      seen.set(key, { entityType: ref.entityType, recordId: ref.recordId, organizationId: orgId })
    }
  }
  return Array.from(seen.values())
}

export function createAuditLogsPrivacyHandler(
  actionLogService: ActionLogService,
  options: { sleep?: (ms: number) => Promise<void>; retryAttempts?: number; retryDelayMs?: number } = {},
): PrivacyPostEraseHandler & Required<Pick<PrivacyHandler, 'pruneExpired'>> {
  const sleep = options.sleep ?? defaultSleep
  const retryAttempts = options.retryAttempts ?? UNDOING_RETRY_ATTEMPTS
  const retryDelayMs = options.retryDelayMs ?? UNDOING_RETRY_DELAY_MS

  return {
    async postErase(context: PrivacyPostEraseContext, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const targetRefs = opts.previousPending?.refs && opts.previousPending.refs.length > 0
        ? opts.previousPending.refs
        : context.touchedRefs

      if (targetRefs.length === 0) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          tableBreakdown: [],
        }
      }

      if (opts.dryRun) {
        const count = await actionLogService.countStrippableForResources(context.scope, targetRefs)
        return {
          deleted: 0,
          anonymized: count,
          retained: [],
          touched: [],
          filesToDelete: [],
          tableBreakdown: count > 0
            ? [{ table: 'action_logs', action: 'anonymize', count }]
            : [],
        }
      }

      let remainingRefs: ReadonlyArray<{ entityType: string; recordId: string; organizationId?: string | null }> = targetRefs
      let totalStripped = 0
      let pendingCount = 0

      for (let attempt = 0; attempt <= retryAttempts; attempt += 1) {
        const outcome = await actionLogService.stripForResources(context.scope, remainingRefs)
        totalStripped += outcome.stripped
        pendingCount = outcome.pending
        if (pendingCount === 0) {
          remainingRefs = []
          break
        }
        remainingRefs = outcome.pendingRefs.length > 0 ? outcome.pendingRefs : remainingRefs
        if (attempt < retryAttempts) {
          await sleep(retryDelayMs * (attempt + 1))
        }
      }

      const pendingRefs = pendingCount > 0 ? normalizePendingRefs(remainingRefs) : []

      return {
        deleted: 0,
        anonymized: totalStripped,
        retained: [],
        touched: [],
        filesToDelete: [],
        tableBreakdown: totalStripped > 0
          ? [{ table: 'action_logs', action: 'anonymize', count: totalStripped }]
          : [],
        pending: pendingRefs.length > 0 ? { refs: pendingRefs } : null,
      }
    },

    async pruneExpired(
      scope: PrivacyScope,
      olderThan: Date,
      opts: { dryRun: boolean; limit: number },
    ): Promise<{ deleted: number; anonymized: number; done: boolean }> {
      return actionLogService.pruneExpiredActionLogs(scope, olderThan, opts)
    },
  }
}
