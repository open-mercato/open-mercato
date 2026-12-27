import {
  GOOGLE_OAUTH_AUTHORIZE_URL,
  GOOGLE_OAUTH_REVOKE_URL,
  GOOGLE_OAUTH_TOKEN_URL,
  GOOGLE_OAUTH_USERINFO_URL,
  RealGoogleOAuthClient,
  tokenResponseToExpiresAt,
  type BuildAuthorizeUrlInput,
  type ExchangeCodeInput,
  type FetchUserInfoOptions,
  type GoogleOAuthClient,
  type RefreshTokenInput,
  type RevokeTokenInput,
  type TokenResponse,
  type UserInfoResponse,
} from '@open-mercato/google-auth'
import { parseScopes } from './credentials'

export {
  tokenResponseToExpiresAt,
  type BuildAuthorizeUrlInput,
  type ExchangeCodeInput,
  type FetchUserInfoOptions,
  type GoogleOAuthClient,
  type RefreshTokenInput,
  type RevokeTokenInput,
  type TokenResponse,
  type UserInfoResponse,
}

export const GMAIL_OAUTH_AUTHORIZE_URL = GOOGLE_OAUTH_AUTHORIZE_URL
export const GMAIL_OAUTH_REVOKE_URL = GOOGLE_OAUTH_REVOKE_URL
export const GMAIL_OAUTH_TOKEN_URL = GOOGLE_OAUTH_TOKEN_URL
export const GMAIL_OAUTH_USERINFO_URL = GOOGLE_OAUTH_USERINFO_URL

class GmailGoogleOAuthClient extends RealGoogleOAuthClient {
  override buildAuthorizeUrl(input: BuildAuthorizeUrlInput): string {
    return super.buildAuthorizeUrl({
      ...input,
      scopes: input.scopes.length ? input.scopes : parseScopes(undefined),
    })
  }

  override async exchangeCode(input: ExchangeCodeInput): Promise<TokenResponse> {
    return super.exchangeCode({
      ...input,
      errorLabel: input.errorLabel ?? 'Gmail OAuth code exchange failed',
    })
  }

  override async refreshToken(input: RefreshTokenInput): Promise<TokenResponse> {
    return super.refreshToken({
      ...input,
      errorLabel: input.errorLabel ?? 'Gmail OAuth refresh failed',
    })
  }

  override async revokeToken(input: RevokeTokenInput): Promise<void> {
    return super.revokeToken({
      ...input,
      errorLabel: input.errorLabel ?? 'Gmail OAuth token revocation failed',
    })
  }
}

let cachedClient: GoogleOAuthClient | null = null

export function getGoogleOAuthClient(): GoogleOAuthClient {
  if (!cachedClient) cachedClient = new GmailGoogleOAuthClient()
  return cachedClient
}

export function setGoogleOAuthClient(client: GoogleOAuthClient | null): void {
  cachedClient = client
}
