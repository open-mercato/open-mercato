import { getIntegration } from '@open-mercato/shared/modules/integrations/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { getChannelAdapter } from '@open-mercato/core/modules/communication_channels/lib/registry'
import { resolveOAuthClientCredentials } from '@open-mercato/core/modules/communication_channels/lib/oauth-client-config'
import { resolveProviderRequiredConnectFeatures } from '@open-mercato/core/modules/communication_channels/lib/provider-policy'
import {
  getCalendarProviderAdapter,
  listCalendarProviderAdapters,
  type CalendarProviderAvailability,
  type CalendarProviderCatalogItem,
} from './provider'

const logger = createLogger('calendar_sync').child({ component: 'provider-catalog' })

type CredentialsServiceLike = Parameters<typeof resolveOAuthClientCredentials>[0]

type IntegrationStateServiceLike = {
  isEnabled: (
    integrationId: string,
    scope: { organizationId: string; tenantId: string },
  ) => Promise<boolean>
}

type RbacServiceLike = {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

type ContainerLike = {
  resolve: <T = unknown>(name: string, opts?: { allowUnregistered?: boolean }) => T
}

function tryResolve<T>(container: ContainerLike, token: string): T | null {
  try {
    return container.resolve<T>(token, { allowUnregistered: true }) ?? null
  } catch {
    return null
  }
}

export async function isCalendarIntegrationEnabled(
  container: ContainerLike,
  providerKey: string,
  scope: { tenantId: string; organizationId: string | null; organizationIds?: string[] },
): Promise<boolean> {
  const integrationId = `channel_${providerKey}`
  const stateService = tryResolve<IntegrationStateServiceLike>(container, 'integrationStateService')
  if (stateService && typeof stateService.isEnabled === 'function') {
    if (scope.organizationId) {
      try {
        return await stateService.isEnabled(integrationId, {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        })
      } catch (err) {
        logger.warn('Failed to resolve integration enabled state', { integrationId, err })
        getTelemetryRuntime()?.reportError(err, {
          module: 'calendar_sync',
          code: 'calendar_sync.provider_catalog.integration_state_failed',
        })
        return false
      }
    }
    if (Array.isArray(scope.organizationIds) && scope.organizationIds.length > 0) {
      try {
        const checks = await Promise.all(
          scope.organizationIds.map((orgId) =>
            stateService.isEnabled(integrationId, {
              tenantId: scope.tenantId,
              organizationId: orgId,
            }),
          ),
        )
        return checks.some(Boolean)
      } catch (err) {
        logger.warn('Failed to resolve integration enabled state across organizations', { integrationId, err })
        getTelemetryRuntime()?.reportError(err, {
          module: 'calendar_sync',
          code: 'calendar_sync.provider_catalog.integration_state_failed',
        })
        return false
      }
    }
  }
  const definition = getIntegration(integrationId)
  if (definition?.defaultState?.isEnabled === false) return false
  return true
}

/**
 * Checks whether an existing connection's provider is currently installed AND enabled.
 * Previously connected accounts whose provider was uninstalled or disabled remain visible
 * in Calendar Hub with an unavailable status.
 */
export async function isCalendarProviderAvailable(
  container: ContainerLike,
  providerKey: string,
  scope: { tenantId: string; organizationId: string | null; organizationIds?: string[] },
): Promise<boolean> {
  const calendarAdapter = getCalendarProviderAdapter(providerKey)
  if (!calendarAdapter) return false
  const channelAdapter = getChannelAdapter(providerKey)
  if (!channelAdapter || typeof channelAdapter.buildOAuthAuthorizeUrl !== 'function') return false
  return isCalendarIntegrationEnabled(container, providerKey, scope)
}

export type ListCalendarProviderCatalogParams = {
  container: ContainerLike
  tenantId: string
  organizationId: string | null
  organizationIds?: string[]
  userId?: string | null
  checkUserConnectPermission?: boolean
}

/**
 * Builds the provider-neutral catalog of eligible calendar providers from
 * `listCalendarProviderAdapters()`, joined with enabled integration state,
 * the OAuth ChannelAdapter, OAuth client configuration status, and caller RBAC.
 *
 * Excludes disabled offerings and never returns credentials.
 */
export async function listCalendarProviderCatalog(
  params: ListCalendarProviderCatalogParams,
): Promise<CalendarProviderCatalogItem[]> {
  const { container, tenantId, organizationId, organizationIds, userId, checkUserConnectPermission = true } = params
  const credentialsService = tryResolve<CredentialsServiceLike>(container, 'integrationCredentialsService')
  const rbacService = checkUserConnectPermission && userId
    ? tryResolve<RbacServiceLike>(container, 'rbacService')
    : null

  const adapters = listCalendarProviderAdapters()
  const items: CalendarProviderCatalogItem[] = []

  for (const calendarAdapter of adapters) {
    const providerKey = calendarAdapter.providerKey
    const channelAdapter = getChannelAdapter(providerKey)
    if (!channelAdapter || typeof channelAdapter.buildOAuthAuthorizeUrl !== 'function') {
      continue
    }

    const enabled = await isCalendarIntegrationEnabled(container, providerKey, {
      tenantId,
      organizationId,
      organizationIds,
    })
    if (!enabled) continue

    const integrationId = `channel_${providerKey}`
    const definition = getIntegration(integrationId)

    let availability: CalendarProviderAvailability = 'setup_required'
    let hasPermission = true

    if (checkUserConnectPermission && userId) {
      const requiredFeatures = Array.from(
        new Set(['communication_channels.connect_user_channel', ...resolveProviderRequiredConnectFeatures(channelAdapter)]),
      )
      if (!rbacService || typeof rbacService.userHasAllFeatures !== 'function') {
        hasPermission = false
      } else {
        try {
          hasPermission = await rbacService.userHasAllFeatures(userId, requiredFeatures, {
            tenantId,
            organizationId,
          })
        } catch (err) {
          logger.warn('Failed to evaluate provider connect permissions', { providerKey, err })
          getTelemetryRuntime()?.reportError(err, {
            module: 'calendar_sync',
            code: 'calendar_sync.provider_catalog.rbac_check_failed',
          })
          hasPermission = false
        }
      }
    }

    if (!hasPermission) {
      availability = 'forbidden'
    } else {
      try {
        const credentials = await resolveOAuthClientCredentials(
          credentialsService,
          providerKey,
          { tenantId, organizationId },
          {
            requireComplete: true,
            fallbackProviderKeys: channelAdapter.oauthClientFallbackProviderKeys,
          },
        )
        availability = credentials ? 'ready' : 'setup_required'
      } catch (err) {
        logger.warn('Failed to resolve OAuth client credentials for provider catalog', { providerKey, err })
        getTelemetryRuntime()?.reportError(err, {
          module: 'calendar_sync',
          code: 'calendar_sync.provider_catalog.credentials_lookup_failed',
        })
        availability = 'setup_required'
      }
    }

    items.push({
      providerKey,
      suiteLabelKey: calendarAdapter.suiteLabelKey ?? calendarAdapter.labelKey,
      labelKey: calendarAdapter.labelKey,
      icon: calendarAdapter.icon ?? definition?.icon ?? null,
      integrationId,
      availability,
    })
  }

  return items
}
