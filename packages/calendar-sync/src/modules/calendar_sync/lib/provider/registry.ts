import { getChannelAdapter } from '@open-mercato/core/modules/communication_channels/lib/registry'
import { CALENDAR_PROVIDER_CONTRACT_VERSION, type CalendarProviderAdapter } from './types'

const REGISTRY_SYMBOL = Symbol.for('@open-mercato/calendar-sync/provider-registry')

function getRegistryMap(): Map<string, CalendarProviderAdapter> {
  const g = globalThis as Record<symbol, Map<string, CalendarProviderAdapter> | undefined>
  let map = g[REGISTRY_SYMBOL]
  if (!map) {
    map = new Map<string, CalendarProviderAdapter>()
    g[REGISTRY_SYMBOL] = map
  }
  return map
}

function validateAdapter(adapter: CalendarProviderAdapter): void {
  if (!adapter || typeof adapter !== 'object') {
    throw new Error('[internal] CalendarProviderAdapter must be an object')
  }
  if (adapter.contractVersion !== undefined && adapter.contractVersion !== CALENDAR_PROVIDER_CONTRACT_VERSION) {
    throw new Error('[internal] Unsupported CalendarProviderAdapter version')
  }
  if (typeof adapter.providerKey !== 'string' || !adapter.providerKey.trim()) {
    throw new Error('[internal] CalendarProviderAdapter.providerKey is required')
  }
  if (typeof adapter.labelKey !== 'string' || !adapter.labelKey.trim()) {
    throw new Error(`[internal] CalendarProviderAdapter(${adapter.providerKey}).labelKey is required`)
  }
  if (!adapter.capabilities || typeof adapter.capabilities !== 'object') {
    throw new Error(`[internal] CalendarProviderAdapter(${adapter.providerKey}).capabilities is required`)
  }
  if (!adapter.providerStateSchema || typeof adapter.providerStateSchema.safeParse !== 'function') {
    throw new Error(`[internal] CalendarProviderAdapter(${adapter.providerKey}).providerStateSchema must be a Zod schema`)
  }

  const requiredMethods = [
    'resolvePrimaryCalendar',
    'listChanges',
    'listInstances',
    'getEvent',
    'insertEvent',
    'patchEvent',
    'cancelEvent',
    'deleteEvent',
  ] as const
  for (const method of requiredMethods) {
    if (typeof adapter[method] !== 'function') {
      throw new Error(`[internal] CalendarProviderAdapter(${adapter.providerKey}).${method} must be a function`)
    }
  }

  const hasParseNotification = typeof adapter.parseNotification === 'function'
  if (adapter.capabilities.changeNotifications && !hasParseNotification) {
    throw new Error(
      `[internal] CalendarProviderAdapter(${adapter.providerKey}) declares capabilities.changeNotifications=true without implementing parseNotification`,
    )
  }
  if (!adapter.capabilities.changeNotifications && hasParseNotification) {
    throw new Error(
      `[internal] CalendarProviderAdapter(${adapter.providerKey}) implements parseNotification while capabilities.changeNotifications=false`,
    )
  }

  if (adapter.capabilities.changeNotifications) {
    const channelAdapter = getChannelAdapter(adapter.providerKey)
    if (channelAdapter) {
      if (typeof channelAdapter.registerPush !== 'function' || typeof channelAdapter.unregisterPush !== 'function') {
        throw new Error(
          `[internal] CalendarProviderAdapter(${adapter.providerKey}) declares changeNotifications=true, so its ChannelAdapter must implement registerPush and unregisterPush`,
        )
      }
    }
  }
}

/**
 * Registers a CalendarProviderAdapter under its `providerKey`.
 * Follows `registerChannelAdapter` semantics:
 * - globalThis-scoped Map (survives hot reload)
 * - structural validation at registration time
 * - throws on duplicate providerKey
 * - returns an unregister function
 */
export function registerCalendarProviderAdapter(adapter: CalendarProviderAdapter): () => void {
  validateAdapter(adapter)
  const map = getRegistryMap()
  if (map.has(adapter.providerKey)) {
    throw new Error(`[internal] CalendarProviderAdapter already registered for providerKey "${adapter.providerKey}"`)
  }
  map.set(adapter.providerKey, adapter)
  return () => {
    if (map.get(adapter.providerKey) === adapter) {
      map.delete(adapter.providerKey)
    }
  }
}

export function hasCalendarProviderAdapter(providerKey: string): boolean {
  return getRegistryMap().has(providerKey)
}

export function getCalendarProviderAdapter(providerKey: string): CalendarProviderAdapter | undefined {
  return getRegistryMap().get(providerKey)
}

export function listCalendarProviderAdapters(): CalendarProviderAdapter[] {
  return Array.from(getRegistryMap().values())
}

export function clearCalendarProviderAdaptersForTest(): void {
  getRegistryMap().clear()
}
