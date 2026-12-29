import { reportAiAssistantError } from './report-ai-assistant-error'
import {
  assertStaticallySafeOutboundUrl,
  safeOutboundFetch,
  UnsafeOutboundUrlError,
  type HostLookup,
  type PinnedFetch,
} from '@open-mercato/shared/lib/url-safety'
import {
  isExplicitLoopbackAllowlisted,
  isLoopbackHostname,
  readBaseurlAllowlist,
} from './baseurl-allowlist'

export class AiOutboundRedirectError extends Error {
  readonly code = 'ai_outbound_redirect_blocked'
  readonly status: number

  constructor(status: number) {
    super(`[internal] AI outbound request rejected HTTP ${status} redirect`)
    this.name = 'AiOutboundRedirectError'
    this.status = status
  }
}

export interface HardenedAiFetchOptions {
  /** Override env lookup when reading `AI_RUNTIME_BASEURL_ALLOWLIST`. */
  env?: Record<string, string | undefined>
  /** Explicit allowlist override (defaults to `readBaseurlAllowlist(env)`). */
  allowlist?: string[]
  /**
   * Permit direct loopback requests (e.g., for static local presets such as
   * Ollama configured on localhost). Never permits non-loopback private or
   * cloud-metadata IPs.
   */
  allowStaticLoopback?: boolean
  /** Optional DNS lookup seam for deterministic unit testing. */
  lookupHost?: HostLookup
  /** Optional fetch implementation seam for unit testing. */
  fetchImpl?: typeof fetch
  /** Optional pinned fetch seam for unit testing. */
  pinnedFetchImpl?: PinnedFetch
}

function toUrlString(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function isMockedGlobalFetch(): boolean {
  const fn = globalThis.fetch as unknown as { _isMockFunction?: boolean; mock?: unknown } | undefined
  return Boolean(fn && (fn._isMockFunction === true || typeof fn.mock === 'object'))
}

function shouldAllowLoopbackTarget(rawUrl: string, options: HardenedAiFetchOptions): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.username || parsed.password) return false
  if (!isLoopbackHostname(parsed.hostname)) return false
  if (options.allowStaticLoopback) return true
  const allowlist = options.allowlist ?? readBaseurlAllowlist(options.env)
  return isExplicitLoopbackAllowlisted(rawUrl, allowlist)
}

/**
 * Returns a `fetch`-compatible function for AI provider, moderation, and
 * decision-model adapters that:
 *  1. Rejects embedded credentials, non-HTTP(S) schemes, cloud-metadata/RFC1918
 *     and private/loopback IP ranges (unless explicitly allowlisted as loopback).
 *  2. Pins validated DNS resolution on live sockets via `safeOutboundFetch`.
 *  3. Enforces `redirect: 'manual'` and rejects any 3xx response so custom API
 *     key headers (`x-api-key`, `api-key`, `x-goog-api-key`) and prompt bodies
 *     cannot be exfiltrated via 307/308 redirects (`AI-12`).
 */
export function createHardenedAiFetch(
  options: HardenedAiFetchOptions = {},
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = toUrlString(input)
    const allowPrivate = shouldAllowLoopbackTarget(rawUrl, options)
    const hardenedInit: RequestInit = {
      ...init,
      redirect: 'manual',
    }

    let response: Response
    if (!options.lookupHost && !options.fetchImpl && !options.pinnedFetchImpl && isMockedGlobalFetch()) {
      // Preserve test spies/mocks on `globalThis.fetch` while still enforcing
      // static URL safety, `redirect: 'manual'`, and 3xx redirect rejection.
      assertStaticallySafeOutboundUrl(rawUrl, {
        allowPrivate,
        subject: 'AI provider endpoint URL',
      })
      response = await globalThis.fetch(rawUrl, hardenedInit)
    } else {
      response = await safeOutboundFetch(rawUrl, hardenedInit, {
        allowPrivate,
        subject: 'AI provider endpoint URL',
        ...(options.lookupHost ? { lookupHost: options.lookupHost } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.pinnedFetchImpl ? { pinnedFetchImpl: options.pinnedFetchImpl } : {}),
      })
    }

    if (response.status >= 300 && response.status < 400) {
      try {
        await response.body?.cancel()
      } catch (error) {
        reportAiAssistantError(error, 'ai_assistant.provider_redirect_body_cancel_failed', { status: response.status })
      }
      throw new AiOutboundRedirectError(response.status)
    }
    return response
  }) as typeof fetch
}

export { UnsafeOutboundUrlError }
