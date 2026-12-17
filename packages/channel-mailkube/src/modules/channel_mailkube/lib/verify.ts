import { ApiError, AuthenticationError, RateLimitError } from '@mailkube/mailkube-node'
import { createMailkubeClient } from './client'
import type { MailkubeCredentials } from './credentials'

export const MAILKUBE_VERIFY_TIMEOUT_MS = 8_000

export type MailkubeVerifyFailure = {
  ok: false
  reason: 'api_rejected' | 'from_domain_mismatch' | 'rate_limited' | 'request_failed'
  status?: number
  retryAfter?: number
  domain?: string
  /** The underlying error, for server-side logs only. */
  cause?: string
}

export type MailkubeVerifyResult = { ok: true; domain: string } | MailkubeVerifyFailure

/**
 * Checks the key and its sending domain with `GET /api-keys/me`. A 200 means the key can send;
 * Mailkube answers 403 for every key or account problem.
 */
export async function verifyMailkubeCredentials(credentials: MailkubeCredentials): Promise<MailkubeVerifyResult> {
  let domain: string
  try {
    const key = await createMailkubeClient(credentials.apiKey, { timeoutMs: MAILKUBE_VERIFY_TIMEOUT_MS }).credential.info()
    domain = key.domain.name.toLowerCase()
  } catch (error) {
    const cause = String(error)
    if (error instanceof AuthenticationError) {
      return { ok: false, reason: 'api_rejected', status: error.statusCode, cause }
    }
    if (error instanceof RateLimitError) {
      return {
        ok: false,
        reason: 'rate_limited',
        status: error.statusCode,
        ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
        cause,
      }
    }
    return { ok: false, reason: 'request_failed', ...(error instanceof ApiError ? { status: error.statusCode } : {}), cause }
  }
  const fromDomain = credentials.fromAddress.slice(credentials.fromAddress.lastIndexOf('@') + 1).toLowerCase()
  if (fromDomain !== domain) return { ok: false, reason: 'from_domain_mismatch', domain }
  return { ok: true, domain }
}
