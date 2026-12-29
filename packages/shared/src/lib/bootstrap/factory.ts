import { buildCrudFormSectionSinkEnrichers } from '../crud/form-sections/extension-sinks'
import { getCrudFormSectionManifest, registerCrudFormSectionManifest } from '../crud/form-sections/manifest'
import type { BootstrapData, BootstrapOptions } from './types'
import { registerOrmEntities } from '../db/mikro'
import { registerOrmEntityOwnership } from '../db/entityOwnership'
import { registerAppDiRegistrar, registerDiRegistrars } from '../di/container'
import { registerModules } from '../modules/registry'
import { getApiRouteManifests, registerApiRouteManifests } from '../../modules/registry'
import { registerEntityIds } from '../encryption/entityIds'
import { registerEntityFields } from '../encryption/entityFields'
import { registerSearchModuleConfigs } from '../../modules/search'
import { registerAnalyticsModuleConfigs } from '../../modules/analytics'
import { registerEventModuleConfigs } from '../../modules/events'
import { registerCodeWorkflowEntries } from '../../modules/workflows/code-registry'
import { registerResponseEnrichers } from '../crud/enricher-registry'
import { registerApiInterceptors } from '../crud/interceptor-registry'
import { registerComponentOverrides } from '../../modules/widgets/component-registry'
import { registerMutationGuards } from '../crud/mutation-guard-store'
import { registerCommandInterceptors } from '../commands/command-interceptor-store'
import { registerCommandLoaders } from '../commands/registry'
import { registerNotificationHandlers } from '../notifications/handler-registry'
import { clearRegisteredIntegrations, registerBundles, registerIntegrations } from '../../modules/integrations/types'
import { applyComponentOverridesToEntries } from '../../modules/overrides'

const _bootstrappedKeys = new Set<string>()

// Store the async registration promise so callers can await it if needed
let _asyncRegistrationPromise: Promise<void> | null = null

/**
 * Creates a bootstrap function that registers all application dependencies.
 *
 * The returned function should be called once at application startup.
 * In development mode, it can be called multiple times (for HMR).
 *
 * @param data - All generated registry data from .mercato/generated/
 * @param options - Optional configuration
 * @returns A bootstrap function to call at app startup
 */
export function createBootstrap(data: BootstrapData, options: BootstrapOptions = {}) {
  return function bootstrap(): void {
    const registrationKey = options.registrationKey ?? 'default'
    if (options.appDiRegistrar) {
      registerAppDiRegistrar(options.appDiRegistrar)
    }
    // In development, always re-run registrations to handle HMR
    // (Module state may be reset when Turbopack reloads packages)
    if (_bootstrappedKeys.has(registrationKey) && process.env.NODE_ENV !== 'development') return
    _bootstrappedKeys.add(registrationKey)

    // === 1. Foundation: ORM entities and DI registrars ===
    registerOrmEntities(data.entities)
    if (data.entityOwnershipEntries) {
      registerOrmEntityOwnership(data.entityOwnershipEntries)
    }
    registerDiRegistrars(data.diRegistrars.filter((r): r is NonNullable<typeof r> => r != null))

    // === 2. Modules registry (required by i18n, query engine, dashboards, CLI) ===
    registerModules(data.modules)
    if (data.apiRoutes?.length && getApiRouteManifests().length === 0) {
      registerApiRouteManifests(data.apiRoutes)
    }
    if (data.eventModuleConfigs) registerEventModuleConfigs(data.eventModuleConfigs)
    clearRegisteredIntegrations()
    for (const module of data.modules) {
      if (module.integrations?.length) {
        registerIntegrations(module.integrations)
      }
      if (module.bundles?.length) {
        registerBundles(module.bundles)
      }
    }

    // === 3. Entity IDs (required by encryption, indexing, entity links) ===
    registerEntityIds(data.entityIds)

    // === 4. Entity fields registry (for encryption manager, Turbopack compatibility) ===
    if (data.entityFieldsRegistry) {
      registerEntityFields(data.entityFieldsRegistry)
    }

    // === 5. Search module configs (for search service registration in DI) ===
    if (data.searchModuleConfigs) {
      registerSearchModuleConfigs(data.searchModuleConfigs)
    }

    // === 6. Analytics module configs (for dashboard widgets and analytics API) ===
    if (data.analyticsModuleConfigs) {
      registerAnalyticsModuleConfigs(data.analyticsModuleConfigs)
    }

    // === 6a. Code workflow definitions (so CLI/worker processes resolve them like the app runtime) ===
    if (data.codeWorkflows?.length) {
      registerCodeWorkflowEntries(data.codeWorkflows)
    }

    // === 6b. Response enrichers (for CRUD response enrichment) ===
    if (data.enricherEntries) {
      registerResponseEnrichers(data.enricherEntries)
    }

    // === 6c. API interceptors (for CRUD route interception) ===
    if (data.interceptorEntries) {
      registerApiInterceptors(data.interceptorEntries)
    }

    // === 6d. Component overrides (for page/component replacement) ===
    if (data.componentOverrideEntries) {
      const finalEntries = applyComponentOverridesToEntries(data.componentOverrideEntries)
      const allOverrides = finalEntries.flatMap((entry) => entry.componentOverrides ?? [])
      registerComponentOverrides(allOverrides)
    }

    // === 6e. Mutation guards (for CRUD mutation lifecycle) ===
    if (data.guardEntries) {
      registerMutationGuards(data.guardEntries)
    }

    // === 6f. Command interceptors (for command bus lifecycle) ===
    if (data.commandInterceptorEntries) {
      registerCommandInterceptors(data.commandInterceptorEntries)
    }

    if (data.crudFormSectionServerModules) {
      registerCrudFormSectionManifest(data.crudFormSectionServerModules)
      const sinkEnrichers = buildCrudFormSectionSinkEnrichers(getCrudFormSectionManifest())
      if (sinkEnrichers.length) registerResponseEnrichers([...(data.enricherEntries ?? []), ...sinkEnrichers])
    }

    // === 6f.1. Command loaders (for lazy command handler registration) ===
    if (data.commandLoaderEntries) {
      registerCommandLoaders(data.commandLoaderEntries)
    }

    // === 6g. Notification handlers (reactive notification side-effects) ===
    if (data.notificationHandlerEntries) {
      registerNotificationHandlers(data.notificationHandlerEntries)
    }

    // === 7-8. UI Widgets and Optional packages (async to avoid circular deps) ===
    // Store the promise so CLI context can await it
    _asyncRegistrationPromise = registerWidgetsAndOptionalPackages(data, options)
    void _asyncRegistrationPromise

    options.onRegistrationComplete?.()
  }
}

/**
 * Wait for async registrations (CLI modules, widgets, etc.) to complete.
 * Call this after bootstrap() in CLI context where you need modules immediately.
 */
export async function waitForAsyncRegistration(): Promise<void> {
  if (_asyncRegistrationPromise) {
    await _asyncRegistrationPromise
  }
}

async function registerWidgetsAndOptionalPackages(data: BootstrapData, options: BootstrapOptions): Promise<void> {
  // Register widget data required by server-side injection independently from
  // browser-facing UI registries. API-only bootstraps avoid loading @open-mercato/ui.
  try {
    const coreInjection = await import('@open-mercato/core/modules/widgets/lib/injection')
    // A partitioned runtime still needs its own entries — server-side resolvers read this
    // registry on request paths — it just must not shrink what a fuller partition already
    // published in the same process. Merge does both; skipping registration altogether left
    // API-only processes with an unregistered registry that throws on first read.
    coreInjection.registerCoreInjectionWidgets(
      data.injectionWidgetEntries,
      options.skipCoreInjectionWidgets ? { mode: 'merge' } : undefined,
    )
    coreInjection.registerCoreInjectionTables(data.injectionTables, data.injectionWidgetEntries)
    coreInjection.registerEnabledModuleIds(
      data.modules.map((module) => module.id).filter((id): id is string => typeof id === 'string' && id.length > 0),
    )

    if (!options.skipUiRegistries) {
      const [dashboardRegistry, injectionRegistry] = await Promise.all([
        import('@open-mercato/ui/backend/dashboard/widgetRegistry'),
        import('@open-mercato/ui/backend/injection/widgetRegistry'),
      ])
      dashboardRegistry.registerDashboardWidgets(data.dashboardWidgetEntries)
      injectionRegistry.registerInjectionWidgets(data.injectionWidgetEntries)
    }
  } catch {
    // UI packages may not be available in all contexts
  }

  // Note: Search module configs are registered synchronously in the main bootstrap.
  // The actual registerSearchModule() call happens in core/bootstrap.ts when the
  // DI container is created, using getSearchModuleConfigs() from the global registry.

  // Note: CLI module registration is handled separately in CLI context
  // via bootstrapFromAppRoot in dynamicLoader. We don't import CLI here
  // to avoid Turbopack tracing through the CLI package in Next.js context.
}

/**
 * Check if bootstrap has been called.
 */
export function isBootstrapped(): boolean {
  return _bootstrappedKeys.size > 0
}

/**
 * Reset bootstrap state. Useful for testing.
 */
export function resetBootstrapState(): void {
  _bootstrappedKeys.clear()
}
