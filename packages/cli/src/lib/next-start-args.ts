export const DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS = 65_000
export const MAX_NEXT_KEEP_ALIVE_TIMEOUT_MS = 2_147_483_647

export function resolveNextKeepAliveTimeoutMs(environment: NodeJS.ProcessEnv = process.env): number {
  const raw = environment.OM_SERVER_KEEP_ALIVE_TIMEOUT_MS
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS
  const milliseconds = Math.floor(parsed)
  if (milliseconds <= 0) return DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS
  return Math.min(milliseconds, MAX_NEXT_KEEP_ALIVE_TIMEOUT_MS)
}

export function buildNextStartArgs(
  nextBinary: string,
  environment: NodeJS.ProcessEnv = process.env,
): string[] {
  const args = [nextBinary, 'start', '--keepAliveTimeout', String(resolveNextKeepAliveTimeoutMs(environment))]
  const hostname = environment.OM_SERVER_HOSTNAME?.trim()
  if (hostname) args.push('--hostname', hostname)
  return args
}
