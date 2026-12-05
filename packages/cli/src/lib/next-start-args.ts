export const DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS = 65_000

export function resolveNextKeepAliveTimeoutMs(environment: NodeJS.ProcessEnv = process.env): number {
  const raw = environment.OM_SERVER_KEEP_ALIVE_TIMEOUT_MS
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS
  const milliseconds = Math.floor(parsed)
  return milliseconds > 0 ? milliseconds : DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS
}

export function buildNextStartArgs(
  nextBinary: string,
  environment: NodeJS.ProcessEnv = process.env,
): string[] {
  return [nextBinary, 'start', '--keepAliveTimeout', String(resolveNextKeepAliveTimeoutMs(environment))]
}
