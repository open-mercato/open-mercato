import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  createEntitiesPrivacyHandler,
  createEntitiesPrivacyService,
  type EntitiesPrivacyService,
} from './lib/privacy'

export function register(container: AppContainer) {
  container.register({
    entitiesPrivacyService: asFunction(
      (cradle: { em: EntityManager; tenantEncryptionService?: TenantDataEncryptionService | null }) =>
        createEntitiesPrivacyService(cradle.em, cradle.tenantEncryptionService ?? null),
    )
      .scoped()
      .proxy(),
    entitiesPrivacyHandler: asFunction(
      (cradle: {
        em: EntityManager
        entitiesPrivacyService: EntitiesPrivacyService
        tenantEncryptionService?: TenantDataEncryptionService | null
      }) =>
        createEntitiesPrivacyHandler(
          cradle.em,
          cradle.entitiesPrivacyService,
          cradle.tenantEncryptionService ?? null,
        ),
    )
      .scoped()
      .proxy(),
  })
}

defineProcessDiRegistrar(register)
