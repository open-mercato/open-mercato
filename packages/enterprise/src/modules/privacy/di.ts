import { asFunction, asValue, type AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { TENANT_PURGE_INTERLOCK_DI_KEY } from '@open-mercato/core/modules/directory/lib/tenantLifecycleLock'
import { createPrivacyRequestsPrivacyHandler } from './lib/privacyHandler'
import { createPrivacyRequestService } from './lib/requestService'
import { createPrivacyRetentionRunnerService } from './lib/retentionRunnerService'
import { createPrivacyRetentionSettingsService } from './lib/retentionSettingsService'
import { createPrivacyTenantPurgeInterlock } from './lib/tenantPurgeInterlock'
import { createPrivacyTenantPurgeService } from './lib/tenantPurgeService'

export function register(container: AppContainer) {
  container.register({
    privacyRequestsPrivacyHandler: asFunction(({ em }: { em: EntityManager }) =>
      createPrivacyRequestsPrivacyHandler(em),
    )
      .scoped()
      .proxy(),
    privacyRequestService: asScopedService((scopedContainer) =>
      createPrivacyRequestService({
        container: scopedContainer as unknown as AwilixContainer,
        em: scopedContainer.resolve('em') as EntityManager,
      }),
    ),
    privacyRetentionSettingsService: asScopedService((scopedContainer) =>
      createPrivacyRetentionSettingsService({
        container: scopedContainer as unknown as AwilixContainer,
      }),
    ),
    privacyRetentionRunnerService: asScopedService((scopedContainer) =>
      createPrivacyRetentionRunnerService({
        container: scopedContainer as unknown as AwilixContainer,
        em: scopedContainer.resolve('em') as EntityManager,
      }),
    ),
    privacyTenantPurgeService: asScopedService((scopedContainer) =>
      createPrivacyTenantPurgeService({
        container: scopedContainer as unknown as AwilixContainer,
        em: scopedContainer.resolve('em') as EntityManager,
      }),
    ),
    [TENANT_PURGE_INTERLOCK_DI_KEY]: asValue(createPrivacyTenantPurgeInterlock()),
  })
}

defineProcessDiRegistrar(register)
