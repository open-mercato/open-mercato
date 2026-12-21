export const CALENDAR_SYNC_LEASE_DURATION_MS = 5 * 60 * 1000
export const MAX_ADAPTER_CALL_TIMEOUT_MS = 150_000
export const CALENDAR_SYNC_BACKSTOP_GRACE_MS = 2_000

export type CalendarSyncConfig = {
  webhookBaseUrl: string | null
  pollIntervalMs: number
  importLookbackDays: number
  horizonDays: number
  externalRetentionDays: number
  pageBudget: number
  deleteAbandonDays: number
  discoveryMaxAttempts: number
  cleanupMaxAttempts: number
  errorThreshold: number
  errorRetryMinutes: number
  retireBatch: number
  adapterCallTimeoutMs: number
  inboundRetryMaxAttempts: number
  insertSettleMinutes: number
  cancelledRecheckDays: number
  staleStateMinutes: number
}

function parsePositiveInt(raw: string | undefined, fallback: number, min = 1, max?: number): number {
  if (!raw || !raw.trim()) return fallback
  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed) || parsed < min) return fallback
  if (max !== undefined && parsed > max) return max
  return parsed
}

export function parseDurationMs(raw: string | undefined, fallbackMs: number): number {
  if (!raw || !raw.trim()) return fallbackMs
  const trimmed = raw.trim().toLowerCase()
  const match = /^(\d+)(ms|s|m|h|d)?$/.exec(trimmed)
  if (!match) return fallbackMs
  const amount = Number.parseInt(match[1], 10)
  if (!Number.isFinite(amount) || amount <= 0) return fallbackMs
  switch (match[2] ?? 'ms') {
    case 'ms': return amount
    case 's': return amount * 1000
    case 'm': return amount * 60_000
    case 'h': return amount * 3_600_000
    case 'd': return amount * 86_400_000
    default: return fallbackMs
  }
}

export function resolveWebhookBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.OM_CALENDAR_SYNC_WEBHOOK_BASE_URL?.trim()
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:') return null
    return parsed.origin
  } catch {
    return null
  }
}

export function readCalendarSyncConfig(env: NodeJS.ProcessEnv = process.env): CalendarSyncConfig {
  const webhookBaseUrl = resolveWebhookBaseUrl(env)
  const rawTimeout = env.OM_CALENDAR_SYNC_ADAPTER_CALL_TIMEOUT_MS?.trim()
  const adapterCallTimeoutMs = rawTimeout ? Number.parseInt(rawTimeout, 10) : 120_000
  if (!Number.isFinite(adapterCallTimeoutMs) || adapterCallTimeoutMs <= 0 || adapterCallTimeoutMs > MAX_ADAPTER_CALL_TIMEOUT_MS) {
    throw new Error(
      `[internal] OM_CALENDAR_SYNC_ADAPTER_CALL_TIMEOUT_MS must be between 1 and ${MAX_ADAPTER_CALL_TIMEOUT_MS} (50% of the 5-minute lease)`,
    )
  }

  return {
    webhookBaseUrl,
    pollIntervalMs: parseDurationMs(
      env.OM_CALENDAR_SYNC_POLL_INTERVAL,
      webhookBaseUrl ? 15 * 60_000 : 5 * 60_000,
    ),
    importLookbackDays: parsePositiveInt(env.OM_CALENDAR_SYNC_IMPORT_LOOKBACK_DAYS, 90, 1, 3650),
    horizonDays: parsePositiveInt(env.OM_CALENDAR_SYNC_HORIZON_DAYS, 180, 1, 3650),
    externalRetentionDays: parsePositiveInt(env.OM_CALENDAR_SYNC_EXTERNAL_RETENTION_DAYS, 365, 1, 3650),
    pageBudget: parsePositiveInt(env.OM_CALENDAR_SYNC_PAGE_BUDGET, 8, 1, 200),
    deleteAbandonDays: parsePositiveInt(env.OM_CALENDAR_SYNC_DELETE_ABANDON_DAYS, 7, 1, 365),
    discoveryMaxAttempts: parsePositiveInt(env.OM_CALENDAR_SYNC_DISCOVERY_MAX_ATTEMPTS, 10, 1, 100),
    cleanupMaxAttempts: parsePositiveInt(env.OM_CALENDAR_SYNC_CLEANUP_MAX_ATTEMPTS, 10, 1, 100),
    errorThreshold: parsePositiveInt(env.OM_CALENDAR_SYNC_ERROR_THRESHOLD, 5, 1, 100),
    errorRetryMinutes: parsePositiveInt(env.OM_CALENDAR_SYNC_ERROR_RETRY_MINUTES, 60, 1, 10_080),
    retireBatch: parsePositiveInt(env.OM_CALENDAR_SYNC_RETIRE_BATCH, 50, 1, 500),
    adapterCallTimeoutMs,
    inboundRetryMaxAttempts: parsePositiveInt(env.OM_CALENDAR_SYNC_INBOUND_RETRY_MAX_ATTEMPTS, 10, 1, 100),
    insertSettleMinutes: parsePositiveInt(env.OM_CALENDAR_SYNC_INSERT_SETTLE_MINUTES, 10, 1, 1440),
    cancelledRecheckDays: parsePositiveInt(env.OM_CALENDAR_SYNC_CANCELLED_RECHECK_DAYS, 31, 1, 365),
    staleStateMinutes: parsePositiveInt(env.OM_CALENDAR_SYNC_STALE_STATE_MINUTES, 15, 1, 1440),
  }
}

export function buildCalendarSyncWebhookUrl(providerKey: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const origin = resolveWebhookBaseUrl(env)
  if (!origin) return null
  return `${origin}/api/calendar_sync/webhook/${encodeURIComponent(providerKey)}`
}
