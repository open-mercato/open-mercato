import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import {
  registerAclFeatureCatalogProvider,
  type AclFeatureCatalogProvider,
} from '@open-mercato/shared/lib/auth/featureCatalog'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  createEntitiesCustomRecordsPrivacyHandler,
  type CustomEntityPrivacyAttachmentServiceLike,
} from './lib/custom-entity-privacy-handler'
import {
  createEntitiesPrivacyHandler,
  createEntitiesPrivacyService,
  type EntitiesPrivacyService,
} from './lib/privacy'
import { synthesizeRestrictedEntityFeatures } from './lib/restrictedEntityFeatures'

const restrictedEntityFeatureCatalogProvider: AclFeatureCatalogProvider = {
  async listFeatures({ tenantId, container: scopedContainer }) {
    const em = tryResolve<EntityManager>(scopedContainer, 'em')
    if (!em) return []
    return synthesizeRestrictedEntityFeatures(em, tenantId)
  },
}

export function register(container: AppContainer) {
  registerAclFeatureCatalogProvider(container, restrictedEntityFeatureCatalogProvider)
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
    entitiesCustomRecordsPrivacyHandler: asScopedService((scopedContainer) =>
      createEntitiesCustomRecordsPrivacyHandler(
        scopedContainer.resolve<EntityManager>('em'),
        tryResolve<TenantDataEncryptionService>(scopedContainer, 'tenantEncryptionService'),
        {
          cache: tryResolve<CacheStrategy>(scopedContainer, 'cache'),
          attachmentService: tryResolve<CustomEntityPrivacyAttachmentServiceLike>(scopedContainer, 'attachmentService'),
        },
      ),
    ),
  })
}

defineProcessDiRegistrar(register)
