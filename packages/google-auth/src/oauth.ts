import {
  requestOAuthToken,
  tokenResponseToExpiresAt,
  type OAuthTokenResponse,
} from '@open-mercato/core/modules/communication_channels/lib/oauth-token'
import { parseScopes } from './credentials'
import { GoogleHttpError } from './errors'

export { tokenResponseToExpiresAt }

export const GOOGLE_OAUTH_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const GOOGLE_OAUTH_REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
export const GOOGLE_OAUTH_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo'

export type GoogleFetchTransport = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export interface BuildAuthorizeUrlInput {
  clientId: string
  redirectUri: string
  state: string
  scopes: string[]
  loginHint?: string
  authorizeUrl?: string
}

export interface ExchangeCodeInput {
  clientId: string
  clientSecret: string
  redirectUri: string
  code: string
  tokenUrl?: string
  errorLabel?: string
}

export interface RefreshTokenInput {
  clientId: string
  clientSecret: string
  refreshToken: string
  tokenUrl?: string
  errorLabel?: string
}

export interface RevokeTokenInput {
  token: string
  revokeUrl?: string
  transport?: GoogleFetchTransport
  timeoutMs?: number
  signal?: AbortSignal
  errorLabel?: string
}

export interface FetchUserInfoOptions {
  transport?: GoogleFetchTransport
  timeoutMs?: number
  signal?: AbortSignal
  userinfoUrl?: string
}

export type TokenResponse = OAuthTokenResponse

export interface UserInfoResponse {
  sub?: string
  email?: string
  email_verified?: boolean
  name?: string
  picture?: string
}

export interface GoogleOAuthClient {
  buildAuthorizeUrl(input: BuildAuthorizeUrlInput): string
  exchangeCode(input: ExchangeCodeInput): Promise<TokenResponse>
  refreshToken(input: RefreshTokenInput): Promise<TokenResponse>
  revokeToken?(input: RevokeTokenInput): Promise<void>
  fetchUserInfo(accessToken: string, options?: FetchUserInfoOptions): Promise<UserInfoResponse>
}

function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs))
  if (!externalSignal) return timeoutSignal
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([externalSignal, timeoutSignal])
  }
  return externalSignal
}

export async function revokeGoogleToken(input: RevokeTokenInput): Promise<void> {
  const token = input.token.trim()
  if (!token) return
  const transport = input.transport ?? fetch
  const timeoutMs = input.timeoutMs ?? 8_000
  const url = input.revokeUrl ?? GOOGLE_OAUTH_REVOKE_URL
  const errorLabel = input.errorLabel ?? 'Google OAuth token revocation failed'
  const signal = combineSignals(timeoutMs, input.signal)
  const params = new URLSearchParams()
  params.set('token', token)

  const res = await transport(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
    redirect: 'manual',
    signal,
  })
  if (res.status === 200) {
    await res.body?.cancel().catch(() => undefined)
    return
  }
  const rawBody = await res.text().catch(() => '')
  let parsedError: string | undefined
  try {
    const parsed = JSON.parse(rawBody) as { error?: unknown }
    if (typeof parsed?.error === 'string') parsedError = parsed.error
  } catch {
    parsedError = undefined
  }
  // RFC 7009 / Google OAuth2: an already-revoked or expired token answers 400 invalid_token.
  if (res.status === 400 && parsedError === 'invalid_token') {
    return
  }
  throw new GoogleHttpError(
    `${errorLabel}: ${parsedError ?? `${res.status} ${res.statusText}`}`,
    {
      status: res.status,
      headers: res.headers,
      body: parsedError ?? '',
      code: 'google_revoke_failed',
    },
  )
}

export async function fetchGoogleUserInfo(
  accessToken: string,
  options?: FetchUserInfoOptions,
): Promise<UserInfoResponse> {
  const transport = options?.transport ?? fetch
  const timeoutMs = options?.timeoutMs ?? 10_000
  const url = options?.userinfoUrl ?? GOOGLE_OAUTH_USERINFO_URL
  const signal = combineSignals(timeoutMs, options?.signal)

  const res = await transport(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal,
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new GoogleHttpError(`Google userinfo fetch failed: ${res.status} ${res.statusText}`, {
      status: res.status,
      headers: res.headers,
      body,
      code: 'google_userinfo_failed',
    })
  }
  return (await res.json()) as UserInfoResponse
}

export class RealGoogleOAuthClient implements GoogleOAuthClient {
  buildAuthorizeUrl(input: BuildAuthorizeUrlInput): string {
    const url = new URL(input.authorizeUrl ?? GOOGLE_OAUTH_AUTHORIZE_URL)
    url.searchParams.set('client_id', input.clientId)
    url.searchParams.set('redirect_uri', input.redirectUri)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', (input.scopes.length ? input.scopes : parseScopes(undefined)).join(' '))
    url.searchParams.set('state', input.state)
    url.searchParams.set('access_type', 'offline')
    url.searchParams.set('prompt', 'consent')
    url.searchParams.set('include_granted_scopes', 'true')
    if (input.loginHint) url.searchParams.set('login_hint', input.loginHint)
    return url.toString()
  }

  async exchangeCode(input: ExchangeCodeInput): Promise<TokenResponse> {
    const params = new URLSearchParams()
    params.set('grant_type', 'authorization_code')
    params.set('code', input.code)
    params.set('redirect_uri', input.redirectUri)
    params.set('client_id', input.clientId)
    params.set('client_secret', input.clientSecret)
    return requestOAuthToken(input.tokenUrl ?? GOOGLE_OAUTH_TOKEN_URL, params, {
      errorLabel: input.errorLabel ?? 'Google OAuth code exchange failed',
    })
  }

  async refreshToken(input: RefreshTokenInput): Promise<TokenResponse> {
    const params = new URLSearchParams()
    params.set('grant_type', 'refresh_token')
    params.set('refresh_token', input.refreshToken)
    params.set('client_id', input.clientId)
    params.set('client_secret', input.clientSecret)
    return requestOAuthToken(input.tokenUrl ?? GOOGLE_OAUTH_TOKEN_URL, params, {
      errorLabel: input.errorLabel ?? 'Google OAuth refresh failed',
    })
  }

  async revokeToken(input: RevokeTokenInput): Promise<void> {
    return revokeGoogleToken({
      ...input,
      errorLabel: input.errorLabel ?? 'Google OAuth token revocation failed',
    })
  }

  async fetchUserInfo(
    accessToken: string,
    options?: FetchUserInfoOptions,
  ): Promise<UserInfoResponse> {
    return fetchGoogleUserInfo(accessToken, options)
  }
}

let cachedClient: GoogleOAuthClient | null = null

export function getGoogleOAuthClient(): GoogleOAuthClient {
  if (!cachedClient) cachedClient = new RealGoogleOAuthClient()
  return cachedClient
}

export function setGoogleOAuthClient(client: GoogleOAuthClient | null): void {
  cachedClient = client
}
