import { z } from 'zod'
import type { ChannelAdapter } from './adapter'

const CALENDAR_CONNECT_FEATURE = 'calendar_sync.connect'
const SELECTED_ORG_COOKIE_NAME = 'om_selected_org'
const uuidSchema = z.string().uuid()

/**
 * Returns additional RBAC features (beyond `communication_channels.connect_user_channel`)
 * required to connect, reconnect, or manage a per-user channel for this adapter.
 *
 * Calendar providers declare `requiredConnectFeatures` on their adapter; as defense in
 * depth, any `channelType === 'calendar'` adapter always requires `calendar_sync.connect`.
 */
export function resolveProviderRequiredConnectFeatures(
  adapter: Pick<ChannelAdapter, 'channelType' | 'requiredConnectFeatures'> | null | undefined,
): string[] {
  const features = new Set<string>()
  if (Array.isArray(adapter?.requiredConnectFeatures)) {
    for (const feature of adapter.requiredConnectFeatures) {
      if (typeof feature === 'string' && feature.trim().length > 0) {
        features.add(feature.trim())
      }
    }
  }
  if (adapter?.channelType === 'calendar') {
    features.add(CALENDAR_CONNECT_FEATURE)
  }
  return Array.from(features)
}

/**
 * Presentation-boundary classifier: calendar-only channels live in Calendar Hub
 * rather than the generic Communication Channels table.
 */
export function isCalendarOnlyChannelType(channelType: string | null | undefined): boolean {
  return channelType === 'calendar'
}

function readCookieValue(cookieHeader: string, name: string): string | null {
  if (!cookieHeader) return null
  for (const segment of cookieHeader.split(';')) {
    const trimmed = segment.trim()
    if (trimmed.startsWith(`${name}=`)) {
      try {
        return decodeURIComponent(trimmed.slice(name.length + 1))
      } catch {
        return trimmed.slice(name.length + 1)
      }
    }
  }
  return null
}

/**
 * Resolves the caller's active organization id consistently across both OAuth
 * initiate and callback legs: honours a valid UUID `om_selected_org` cookie
 * (ignoring sentinel values such as `all`), falling back to `auth.orgId ?? null`.
 */
export function resolveActiveOrganizationIdFromRequest(
  req: Request,
  auth: { orgId?: string | null } | null | undefined,
): string | null {
  const cookieHeader = req.headers.get('cookie') ?? ''
  const rawSelected = readCookieValue(cookieHeader, SELECTED_ORG_COOKIE_NAME)?.trim()
  if (rawSelected && uuidSchema.safeParse(rawSelected).success) {
    return rawSelected
  }
  const authOrgId = typeof auth?.orgId === 'string' && auth.orgId.trim().length > 0
    ? auth.orgId.trim()
    : null
  return authOrgId
}
