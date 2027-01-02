import type { RunWebAccess } from '../runtime/runWebAccess'
import { hostnameOf, isHostAllowed, type WebSearchGuardrails } from './policy'

/** A web tool refused because of what the run has already seen. */
export const PRIVATE_DATA_WEB_ACCESS_CODE = 'private_data_web_access'

export type WebAccessRefusal = {
  ok: false
  code: typeof PRIVATE_DATA_WEB_ACCESS_CODE
  error: string
}

export type WebSearchDecision = { ok: true; readPages: boolean } | WebAccessRefusal
export type WebFetchDecision = { ok: true } | WebAccessRefusal

const OUTSIDE_RUN = 'web access outside an agent run is limited, because it is unknown which workspace data was read'
const AFTER_PRIVATE_DATA = 'this run has already read workspace data, so its web access is limited'
const SYSTEM_INPUT = 'the input of this run was not entered by a person, so its web access is limited'

const FETCH_RULE =
  'web_fetch can open only the exact links this run\'s own web_search returned before workspace data was read, or hosts on the allowed domains list'
const SEARCH_RULE =
  'web_search is refused: search the web before reading workspace data, or ask an administrator to allow web search after workspace data was read'

function refuse(reason: string, rule: string): WebAccessRefusal {
  return { ok: false, code: PRIVATE_DATA_WEB_ACCESS_CODE, error: `${reason}. ${rule}.` }
}

/** The address as it goes over the wire: a fragment never leaves the client. */
function toRequestAddress(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl)
    url.hash = ''
    return url.href
  } catch {
    return null
  }
}

/**
 * A search query leaves the workspace, so it is refused once private data was
 * read, or when that is unknown (no run), unless the workspace opted in. After
 * an opt-in, result pages are read only when an allowed domains list limits
 * which ones.
 */
export function decideWebSearch(
  access: RunWebAccess | undefined,
  guardrails: WebSearchGuardrails,
): WebSearchDecision {
  if (access && !access.privateDataRead) return { ok: true, readPages: true }
  if (guardrails.searchAfterPrivateData !== true) {
    return refuse(access ? AFTER_PRIVATE_DATA : OUTSIDE_RUN, SEARCH_RULE)
  }
  return { ok: true, readPages: guardrails.allowDomains.length > 0 }
}

/**
 * An address the model wrote itself can carry data in its host, path or query.
 * It is open only while the run has seen nothing but a person's own input.
 * Afterwards the host must be on the allowed domains list, which the engine
 * checks again on every redirect, or the address must be exactly one the run's
 * searches returned.
 */
export function decideWebFetch(
  access: RunWebAccess | undefined,
  guardrails: WebSearchGuardrails,
  rawUrl: string,
): WebFetchDecision {
  if (access && !access.privateDataRead && access.inputEnteredByPerson) return { ok: true }
  const host = hostnameOf(rawUrl)
  if (host && guardrails.allowDomains.length > 0 && isHostAllowed(host, guardrails)) return { ok: true }
  const address = toRequestAddress(rawUrl)
  if (access && address && access.searchResultUrls.has(address)) return { ok: true }
  if (!access) return refuse(OUTSIDE_RUN, FETCH_RULE)
  return refuse(access.privateDataRead ? AFTER_PRIVATE_DATA : SYSTEM_INPUT, FETCH_RULE)
}

export function recordSearchResultUrls(access: RunWebAccess, urls: Iterable<string>): void {
  for (const url of urls) {
    const address = toRequestAddress(url)
    if (address) access.searchResultUrls.add(address)
  }
}
