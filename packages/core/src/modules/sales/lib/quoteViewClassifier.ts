import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveEffectiveTenantId } from './publicQuoteTenantScope'

export type QuoteViewerClass = 'human' | 'bot' | 'own'

export const QUOTE_VIEW_BOT_UA_MARKERS: readonly string[] = [
  'crawler',
  'spider',
  'headlesschrome',
  'headless',
  'python-requests',
  'curl/',
  'wget/',
  'safelinks',
  'proofpoint',
  'mimecast',
  'barracuda',
  'preview',
  'facebookexternalhit',
  'slurp',
]

export const QUOTE_VIEW_BOT_RULE = /(^|[^a-z])bot([^a-z]|$)|[a-z]bot([^a-z]|$)/

export const QUOTE_VIEW_BOT_RULE_DEVICE_EXCLUSIONS: readonly string[] = ['cubot']

function matchesBotRule(lowerCaseUserAgent: string): boolean {
  let candidate = lowerCaseUserAgent
  for (const exclusion of QUOTE_VIEW_BOT_RULE_DEVICE_EXCLUSIONS) {
    candidate = candidate.split(exclusion).join(' ')
  }
  return QUOTE_VIEW_BOT_RULE.test(candidate)
}

export function isBotUserAgent(userAgent: string | null | undefined): boolean {
  const normalized = typeof userAgent === 'string' ? userAgent.trim().toLowerCase() : ''
  if (!normalized) return true
  if (QUOTE_VIEW_BOT_UA_MARKERS.some((marker) => normalized.includes(marker))) return true
  return matchesBotRule(normalized)
}

export function classifyQuoteViewer(input: {
  userAgent: string | null | undefined
  webdriver?: boolean | null
  isOwn: boolean
}): QuoteViewerClass {
  if (input.isOwn) return 'own'
  if (input.webdriver === true) return 'bot'
  if (isBotUserAgent(input.userAgent)) return 'bot'
  return 'human'
}

export async function isOwnStaffViewer(params: {
  auth: AuthContext
  container: AwilixContainer
  request: Request
  quote: { tenantId: string; organizationId: string }
}): Promise<boolean> {
  const { auth, container, request, quote } = params
  if (!auth || !auth.sub) return false
  const effectiveTenantId = resolveEffectiveTenantId(auth)
  if (!effectiveTenantId || effectiveTenantId !== quote.tenantId.toLowerCase()) return false
  const scope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request,
    tenantId: effectiveTenantId,
  })
  if (scope.allowedIds === null) return true
  return scope.allowedIds.includes(quote.organizationId)
}
