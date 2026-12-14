import { registerCustomerExternalMappingMergeParticipant } from './lib/customer-merge-participant'
import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asFunction, asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { IntegrationCredentials, IntegrationLog, IntegrationState, SyncExternalIdMapping } from './data/entities'
import { createCredentialsService } from './lib/credentials-service'
import { createIntegrationStateService } from './lib/state-service'
import { createIntegrationLogService } from './lib/log-service'
import { createHealthService } from './lib/health-service'
import { createIntegrationOAuthGrantService } from './lib/oauth/grant-service'
import type { IntegrationStateService } from './lib/state-service'
import type { IntegrationLogService } from './lib/log-service'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { crudFormSectionOutboxServiceKey } from '@open-mercato/shared/lib/crud/form-sections/outbox'
import { createCrudFormSectionOutboxService } from './lib/crud-form-outbox'
import { createIntegrationsPrivacyHandler } from './lib/privacy'

type Cradle = {
  em: EntityManager
  integrationStateService: IntegrationStateService
  integrationLogService: IntegrationLogService
  tenantEncryptionService: TenantDataEncryptionService
  kmsService: KmsService
}

registerCustomerExternalMappingMergeParticipant()

export function register(container: AppContainer) {
  container.register({
    [crudFormSectionOutboxServiceKey]: asFunction(() => createCrudFormSectionOutboxService(container)).scoped(),
    integrationCredentialsService: asFunction(({ em, tenantEncryptionService }: Cradle) =>
      createCredentialsService(em, tenantEncryptionService),
    ).scoped().proxy(),
    integrationsPrivacyHandler: asScopedService((scope) =>
      createIntegrationsPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    integrationStateService: asFunction(({ em }: Cradle) => createIntegrationStateService(em)).scoped().proxy(),
    integrationLogService: asFunction(({ em }: Cradle) => createIntegrationLogService(em)).scoped().proxy(),
    integrationOAuthGrantService: asFunction((cradle: Cradle) => {
      let kms: KmsService | null = null
      let encryptionService: TenantDataEncryptionService | null = null
      try {
        kms = cradle.kmsService ?? null
      } catch {
        kms = null
      }
      try {
        encryptionService = cradle.tenantEncryptionService ?? null
      } catch {
        encryptionService = null
      }
      return createIntegrationOAuthGrantService({ em: cradle.em, kms, encryptionService })
    }).scoped().proxy(),
    integrationHealthService: asScopedService((container) => (asFunction(({ integrationStateService, integrationLogService }: Cradle) =>
      createHealthService(container, integrationStateService, integrationLogService),
    ).scoped().proxy()).resolve(container)),
    SyncExternalIdMapping: asValue(SyncExternalIdMapping),
    IntegrationCredentials: asValue(IntegrationCredentials),
    IntegrationState: asValue(IntegrationState),
    IntegrationLog: asValue(IntegrationLog),
  })
}

defineProcessDiRegistrar(register)
