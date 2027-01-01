export const DEFAULT_GOOGLE_CALENDAR_API_BASE_URL = 'https://www.googleapis.com/calendar/v3'
export const DEFAULT_GOOGLE_CALENDAR_REQUEST_TIMEOUT_MS = 30_000

export const GOOGLE_CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
] as const

export type GoogleCalendarConfig = {
  apiBaseUrl: string
  requestTimeoutMs: number
  oauthTokenUrl?: string
  oauthRevokeUrl?: string
  oauthUserinfoUrl?: string
  oauthAuthorizeUrl?: string
}

export function readGoogleCalendarConfig(env: NodeJS.ProcessEnv = process.env): GoogleCalendarConfig {
  const rawBase = env.OM_GOOGLE_CALENDAR_API_BASE_URL?.trim()
  let baseEnd = rawBase?.length ?? 0
  while (baseEnd > 0 && rawBase?.[baseEnd - 1] === '/') baseEnd -= 1
  const apiBaseUrl = rawBase ? rawBase.slice(0, baseEnd) : DEFAULT_GOOGLE_CALENDAR_API_BASE_URL

  const rawTimeout = env.OM_GOOGLE_CALENDAR_REQUEST_TIMEOUT_MS?.trim()
  const parsedTimeout = rawTimeout ? Number.parseInt(rawTimeout, 10) : DEFAULT_GOOGLE_CALENDAR_REQUEST_TIMEOUT_MS
  const requestTimeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_GOOGLE_CALENDAR_REQUEST_TIMEOUT_MS

  return {
    apiBaseUrl,
    requestTimeoutMs,
    oauthTokenUrl: env.OM_GOOGLE_CALENDAR_OAUTH_TOKEN_URL?.trim() || undefined,
    oauthRevokeUrl: env.OM_GOOGLE_CALENDAR_OAUTH_REVOKE_URL?.trim() || undefined,
    oauthUserinfoUrl: env.OM_GOOGLE_CALENDAR_OAUTH_USERINFO_URL?.trim() || undefined,
    oauthAuthorizeUrl: env.OM_GOOGLE_CALENDAR_OAUTH_AUTHORIZE_URL?.trim() || undefined,
  }
}
