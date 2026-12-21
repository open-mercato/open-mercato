import { setFulltextProviderManifestLoader } from '@open-mercato/search/fulltext/provider'
import './lib/i18n/register-dictionary-loader'

import type { BootstrapData } from '@open-mercato/shared/lib/bootstrap'
import { enabledModules } from '@/modules'
import { applyModuleOverridesFromEnabledModules } from '@open-mercato/shared/modules/overrides'
import '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-overrides'

import { modules } from '@/.mercato/generated/modules.bootstrap.generated'
import { entities, entityOwnershipEntries } from '@/.mercato/generated/entities.generated'
import { diRegistrars } from '@/.mercato/generated/di.generated'
import { E } from '@/.mercato/generated/entities.ids.generated'
import { entityFieldsRegistry } from '@/.mercato/generated/entity-fields-registry'
import '@/.mercato/generated/translations-fields.generated'
import { injectionTables } from '@/.mercato/generated/injection-tables.generated'
import { searchModuleConfigs } from '@/.mercato/generated/search.generated'
import { eventModuleConfigs } from '@/.mercato/generated/events.generated'
import { registerEventModuleConfigs } from '@open-mercato/shared/modules/events'
import { analyticsModuleConfigs } from '@/.mercato/generated/analytics.generated'
import { crudFormSectionServerModules } from '@/.mercato/generated/crud-form-section-facts.generated'
import { enricherEntries } from '@/.mercato/generated/enrichers.generated'
import { interceptorEntries } from '@/.mercato/generated/interceptors.generated'
import { guardEntries } from '@/.mercato/generated/guards.generated'
import { commandInterceptorEntries } from '@/.mercato/generated/command-interceptors.generated'
import { commandLoaderEntries } from '@/.mercato/generated/command-loaders.generated'
import { messageTypes } from '@/.mercato/generated/message-types.generated'
import { messageObjectTypes } from '@/.mercato/generated/message-objects.generated'
import { notificationTypes } from '@/.mercato/generated/notifications.generated'
import { registerMessageTypes } from '@open-mercato/core/modules/messages/lib/message-types-registry'
import { registerMessageObjectTypes } from '@open-mercato/core/modules/messages/lib/message-objects-registry'
import { registerNotificationTypes } from '@open-mercato/core/modules/notifications/lib/notification-type-registry'
import { runBootstrapRegistrations } from '@/.mercato/generated/bootstrap-registrations.generated'
import { registerGeneratedCodeWorkflows } from '@/.mercato/generated/workflow-registrations.generated'
import { setQueueProviderManifestLoader } from '@open-mercato/queue/driver-runtime'
import { setCacheProviderManifestLoader } from '@open-mercato/shared/lib/cache/providers'
import { setKmsDriverManifestLoader } from '@open-mercato/shared/lib/encryption/kms-driver'
import { setOcrProviderManifestLoader } from '@open-mercato/shared/lib/ocr/provider'
import { setBackupStorageProviderManifestLoader } from '@open-mercato/shared/lib/backups/storage-driver'
import { setStorageProviderManifestLoader } from '@open-mercato/shared/lib/storage/storage-driver'
import { setSearchTokenProviderManifestLoader } from '@open-mercato/shared/lib/search/tokenProvider'
import { registerGuidedTourRegistryLoader } from '@open-mercato/shared/lib/guided-tours/registry-loader'
import { setSchedulerTriggerProviderManifestLoader } from '@open-mercato/scheduler/trigger-provider'
import { setRateLimitAdmissionProviderManifestLoader } from '@open-mercato/shared/lib/ratelimit/admission'
import { setRateLimitProviderManifestLoader } from '@open-mercato/shared/lib/ratelimit/provider'
import { setEventTransportManifestLoader } from '@open-mercato/events/transport'
import { setVectorStoreProviderManifestLoader } from '@open-mercato/search/vector/provider'

applyModuleOverridesFromEnabledModules(enabledModules)
registerEventModuleConfigs(eventModuleConfigs)
registerMessageTypes(messageTypes, { replace: true })
registerMessageObjectTypes(messageObjectTypes, { replace: true })
registerNotificationTypes(notificationTypes, { replace: true })
registerGeneratedCodeWorkflows()
setCacheProviderManifestLoader(() => import('@/.mercato/generated/cache-providers.generated'))
setKmsDriverManifestLoader(() => import('@/.mercato/generated/kms-drivers.generated'))
setOcrProviderManifestLoader(() => import('@/.mercato/generated/ocr-providers.generated'))
setQueueProviderManifestLoader(() => import('@/.mercato/generated/queue-providers.generated'))
setBackupStorageProviderManifestLoader(() => import('@/.mercato/generated/backup-storage-providers.generated'))
setStorageProviderManifestLoader(() => import('@/.mercato/generated/storage-providers.generated'))
setFulltextProviderManifestLoader(() => import('@/.mercato/generated/fulltext-providers.generated'))
setSearchTokenProviderManifestLoader(() => import('@/.mercato/generated/search-token-providers.generated'))
registerGuidedTourRegistryLoader(async () => {
  const [anchors, tours] = await Promise.all([
    import('@/.mercato/generated/tour-anchors.generated'),
    import('@/.mercato/generated/guided-tours.generated'),
  ])
  return { tourAnchorEntries: anchors.tourAnchorEntries, guidedTourEntries: tours.guidedTourEntries }
})
setSchedulerTriggerProviderManifestLoader(() => import('@/.mercato/generated/scheduler-providers.generated'))
setRateLimitAdmissionProviderManifestLoader(() => import('@/.mercato/generated/rate-limit-admission-providers.generated'))
setRateLimitProviderManifestLoader(() => import('@/.mercato/generated/rate-limit-providers.generated'))
setEventTransportManifestLoader(() => import('@/.mercato/generated/event-transport-providers.generated'))
setVectorStoreProviderManifestLoader(() => import('@/.mercato/generated/vector-providers.generated'))
runBootstrapRegistrations()

type ServerFoundationBootstrapData = Omit<
  BootstrapData,
  | 'dashboardWidgetEntries'
  | 'injectionWidgetEntries'
  | 'componentOverrideEntries'
  | 'notificationHandlerEntries'
>

export const serverFoundationBootstrapData: ServerFoundationBootstrapData = {
  modules,
  entities,
  entityOwnershipEntries,
  diRegistrars,
  entityIds: E,
  entityFieldsRegistry,
  injectionTables,
  searchModuleConfigs,
  analyticsModuleConfigs,
  crudFormSectionServerModules,
  enricherEntries,
  interceptorEntries,
  guardEntries,
  commandInterceptorEntries,
  commandLoaderEntries,
}
