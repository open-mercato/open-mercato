import type { ChannelAdapter } from './adapter'

const CALENDAR_CONNECT_FEATURE = 'calendar_sync.connect'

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
