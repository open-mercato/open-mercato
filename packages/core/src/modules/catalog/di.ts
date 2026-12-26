import { createActorPrivacyHandler } from './lib/actorPrivacy'
import { registerCatalogCustomerMergeParticipant } from './lib/customer-merge-participant'
import { catalogAttachmentAssignmentLinks } from './lib/attachment-assignment-links'
import { defineProcessDiRegistrar, registerProcessActivation, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import type { EventBus } from '@open-mercato/events'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { registerIndexDocEnricher, validateIndexDocEnricher } from '@open-mercato/core/modules/query_index/lib/doc-enrichers'
import { DefaultCatalogPricingService, type CatalogPricingService } from './services/catalogPricingService'
import { DefaultCatalogOmnibusService } from './services/catalogOmnibusService'
import { DefaultCatalogBuyerPricingService } from './services/catalogBuyerPricingService'
import { DefaultCatalogScopedProductService } from './services/catalogScopedProductService'
import { DefaultCatalogPriceRowService } from './services/catalogPriceRowService'
import { CatalogProduct, CatalogProductPrice, CatalogProductVariant } from './data/entities'
import { catalogProductScopeKeysEnricher } from './lib/productScopeKeys'
import { createCatalogCategorizationService } from './lib/aiCategorization/categorizationService'
import { DECISION_MODEL_SERVICE } from '@open-mercato/shared/lib/ai/decision-model'
import type { CatalogDecisionModelPort } from './lib/aiCategorization/decisionModelPort'
import { catalogReferenceReader } from './services/catalogReferenceReader'
import type { CatalogCommerceLookup } from './services/catalogCommerceLookup'
import { catalogAnalyticsFixtures } from './seed/analytics-fixtures'
import { agentReferenceResolverDiKey } from '@open-mercato/shared/lib/ai/referenceResolver'
import type { ReferenceResolverRbacService } from '@open-mercato/shared/lib/ai/entityReferenceResolver'
import {
  CATALOG_PRODUCT_REFERENCE_RESOLVER_ID,
  CATALOG_VARIANT_REFERENCE_RESOLVER_ID,
  createCatalogProductReferenceResolver,
  createCatalogVariantReferenceResolver,
} from './lib/referenceResolvers'

type AppCradle = AppContainer['cradle'] & {
  eventBus?: EventBus | null
}

function softCradle<T>(cradle: AppCradle, name: string): T | null {
  try {
    const value = (cradle as Record<string, unknown>)[name]
    return value === undefined || value === null ? null : (value as T)
  } catch {
    return null
  }
}

function registerWithActivation(container: AppContainer, activate: (callback: () => void, validate?: () => void) => void) {
  activate(() => registerCatalogCustomerMergeParticipant())
  activate(() => {
    registerIndexDocEnricher(catalogProductScopeKeysEnricher)
  }, () => validateIndexDocEnricher(catalogProductScopeKeysEnricher))
  container.register({
    catalogActorPrivacyHandler: asScopedService((scope) =>
      createActorPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    catalogAnalyticsFixtures: asValue(catalogAnalyticsFixtures),
    catalogPricingService: asFunction(({ eventBus }: AppCradle) => {
      return new DefaultCatalogPricingService(eventBus ?? null)
    })
      .scoped()
      .proxy(),
    catalogOmnibusService: asFunction((cradle: AppCradle) => {
      return new DefaultCatalogOmnibusService(
        softCradle<ModuleConfigService>(cradle, 'moduleConfigService'),
        softCradle<CacheStrategy>(cradle, 'cache'),
      )
    })
      .scoped()
      .proxy(),
    catalogBuyerPricingService: asFunction((cradle: AppCradle) => {
      const pricingService = softCradle<CatalogPricingService>(cradle, 'catalogPricingService')
      if (!pricingService) {
        throw new Error('[internal] catalogBuyerPricingService requires catalogPricingService to be registered')
      }
      return new DefaultCatalogBuyerPricingService(
        pricingService,
        softCradle<CatalogCommerceLookup>(cradle, 'catalogCommerceLookup') ?? undefined,
      )
    })
      .scoped()
      .proxy(),
    catalogScopedProductService: asFunction(() => new DefaultCatalogScopedProductService())
      .scoped()
      .proxy(),
    catalogCategorizationService: asFunction((cradle: AppCradle) => {
      const configService = softCradle<ModuleConfigService>(cradle, 'moduleConfigService')
      if (!configService) {
        throw new Error('[internal] catalogCategorizationService requires moduleConfigService to be registered')
      }
      const decisionModelPort = softCradle<CatalogDecisionModelPort>(cradle, DECISION_MODEL_SERVICE)
      return createCatalogCategorizationService({ configService, decisionModelPort })
    })
      .scoped()
      .proxy(),
    'attachmentAssignmentLinks.catalog': asValue(catalogAttachmentAssignmentLinks),
    catalogReferenceReader: asValue(catalogReferenceReader),
    catalogPriceRowService: asFunction(() => new DefaultCatalogPriceRowService())
      .singleton()
      .proxy(),
    CatalogProduct: asValue(CatalogProduct),
    CatalogProductPrice: asValue(CatalogProductPrice),
    CatalogProductVariant: asValue(CatalogProductVariant),
    [agentReferenceResolverDiKey(CATALOG_PRODUCT_REFERENCE_RESOLVER_ID)]: asScopedService((container) =>
      createCatalogProductReferenceResolver(
        container.resolve<EntityManager>('em'),
        container.resolve<ReferenceResolverRbacService>('rbacService', { allowUnregistered: true }) ?? null,
      ),
    ),
    [agentReferenceResolverDiKey(CATALOG_VARIANT_REFERENCE_RESOLVER_ID)]: asScopedService((container) =>
      createCatalogVariantReferenceResolver(
        container.resolve<EntityManager>('em'),
        container.resolve<ReferenceResolverRbacService>('rbacService', { allowUnregistered: true }) ?? null,
      ),
    ),
  })
}

export function register(container: AppContainer): void {
  registerWithActivation(container, (activate) => activate())
}

defineProcessDiRegistrar((container: AppContainer) => {
  registerWithActivation(container, (activate, validate) => registerProcessActivation(container, activate, validate))
}, { legacy: register })
