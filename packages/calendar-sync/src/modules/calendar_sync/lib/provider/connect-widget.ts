export const CALENDAR_HUB_RETURN_URL = '/backend/profile/calendar-sync'

export const CALENDAR_SYNC_PROVIDERS_CONNECT_SPOT_ID = 'calendar_sync:providers:connect'

export type CalendarProviderAvailability = 'ready' | 'setup_required' | 'forbidden'

export type CalendarProviderCatalogItem = {
  providerKey: string
  suiteLabelKey: string
  labelKey: string
  icon?: string | null
  integrationId: string
  availability: CalendarProviderAvailability
}

/**
 * Context passed from Calendar Hub into the `calendar_sync:providers:connect`
 * injection spot. Provider widgets filter by `context.providerKey` so only the
 * selected provider renders its consent and connect action.
 */
export type CalendarProviderConnectContext = {
  providerKey: string
  mode: 'connect' | 'reconnect'
  reconnectChannelId?: string | null
  accountIdentifier?: string | null
  returnUrl: string
  availability: CalendarProviderAvailability
  canOpenIntegrationSetup?: boolean
  integrationSetupHref?: string | null
  onCancel?: () => void
  onNotConfigured?: () => void
}
