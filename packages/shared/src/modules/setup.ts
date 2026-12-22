import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'

export const INTEGRATION_PRESET_TENANTS_ENV = 'OM_INTEGRATION_PRESET_TENANTS'

export type TenantCreationSource =
  | 'initialize'
  | 'self-service'
  | 'seed-defaults'
  | 'cli'
  | 'organization-created'

export type TenantSetupScope = {
  tenantId: string
  organizationId: string
}

export type TenantSetupContext = TenantSetupScope & {
  em: EntityManager
  container?: AwilixContainer
  enabledModuleIds?: ReadonlySet<string>
  /**
   * Identifies why this setup hook is running so modules and setup runners can
   * distinguish operator initialization (`'initialize'`) from self-service
   * onboarding (`'self-service'`) or maintenance reruns (`'seed-defaults'`).
   */
  creationSource?: TenantCreationSource
}

export type InitSetupContext = TenantSetupContext & {
  container: AwilixContainer
}

export type DefaultRoleFeatures = {
  superadmin?: string[]
  admin?: string[]
  employee?: string[]
  [customRole: string]: string[] | undefined
}

export type DefaultCustomerRoleFeatures = {
  portal_admin?: string[]
  buyer?: string[]
  viewer?: string[]
  [roleSlug: string]: string[] | undefined
}

export type InstanceConfigDefaultEntry = {
  /** Configuration key name within the owning module's namespace. */
  name: string
  /** Finite JSON-serializable default value restored at instance scope. */
  value: unknown
  /**
   * Optional legacy storage namespace reserved strictly for compatibility exceptions
   * validated by Configs (currently only `vector` for `search`'s `auto_index_enabled`).
   */
  legacyStorageNamespace?: string
}

export type InstanceConfigDefaultsProvider = () => readonly InstanceConfigDefaultEntry[]

export type ModuleSetupConfig = {
  /**
   * Synchronous server-only provider returning instance-level module configuration defaults
   * restored by `yarn mercato configs restore-defaults` before tenant setup.
   * Providers may read environment policy at invocation time and must run without an
   * EntityManager, tenant, credentials, or network I/O.
   */
  instanceConfigDefaults?: InstanceConfigDefaultsProvider

  /**
   * Called inside setupInitialTenant() right after the tenant/org is created.
   * For lightweight structural defaults: settings rows, numbering sequences, configs.
   * Must be idempotent. Always runs (not gated by --no-examples).
   */
  onTenantCreated?: (ctx: TenantSetupContext) => Promise<void>

  /**
   * Called after an organization is created in an existing tenant.
   * For organization-scoped structural defaults that must exist for every
   * organization, including organizations added after `mercato init`.
   * Must be idempotent. Runs from a persistent organization-created subscriber.
   */
  onOrganizationCreated?: (ctx: InitSetupContext) => Promise<void>

  /**
   * Called during `mercato init` after tenant exists.
   * For reference/structural data: dictionaries, tax rates, statuses, units,
   * shipping/payment methods, etc.
   * Always runs (not gated by --no-examples).
   * Modules are called in dependency order (based on ModuleInfo.requires).
   */
  seedDefaults?: (ctx: InitSetupContext) => Promise<void>

  /**
   * Called ONLY for tenants eligible for deployment-level integration env
   * presets — the tenant created by `mercato init` (`creationSource: 'initialize'`)
   * or tenants explicitly listed in `OM_INTEGRATION_PRESET_TENANTS`. Never
   * called for self-service onboarding tenants (`creationSource: 'self-service'`).
   *
   * Must be idempotent. Modules are called in dependency order after `seedDefaults`.
   */
  applyIntegrationPresets?: (ctx: InitSetupContext) => Promise<void>

  /**
   * Called during `mercato init` ONLY when --no-examples is NOT passed.
   * For demo/example data: sample products, customers, orders, etc.
   * Modules are called in dependency order (based on ModuleInfo.requires).
   */
  seedExamples?: (ctx: InitSetupContext) => Promise<void>

  /**
   * Declarative default role-feature assignments.
   * Merged into role ACLs during tenant setup.
   */
  defaultRoleFeatures?: DefaultRoleFeatures

  /**
   * Declarative default customer role-feature assignments.
   * Merged into CustomerRoleAcl records during tenant setup.
   * Keys are customer role slugs (portal_admin, buyer, viewer, or custom).
   */
  defaultCustomerRoleFeatures?: DefaultCustomerRoleFeatures
}

function resolveProcessEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (env) return env
  return typeof process !== 'undefined' ? process.env : undefined
}

export function parseIntegrationPresetTenantIds(env?: NodeJS.ProcessEnv): ReadonlySet<string> {
  const sourceEnv = resolveProcessEnv(env)
  const raw = sourceEnv?.[INTEGRATION_PRESET_TENANTS_ENV]
  if (typeof raw !== 'string') return new Set<string>()
  const normalized = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0 && entry !== '*')
  return new Set(normalized)
}

export function shouldApplyIntegrationEnvPresets(
  context: Pick<TenantSetupContext, 'tenantId' | 'creationSource'>,
  env?: NodeJS.ProcessEnv,
): boolean {
  if (context.creationSource === 'self-service') return false
  if (context.creationSource === 'initialize') return true
  const normalizedTenantId = typeof context.tenantId === 'string'
    ? context.tenantId.trim().toLowerCase()
    : ''
  if (!normalizedTenantId) return false
  return parseIntegrationPresetTenantIds(env).has(normalizedTenantId)
}

export type ModuleWithSetup = {
  id: string
  setup?: ModuleSetupConfig
}

export type RunModuleIntegrationPresetsParams<TModule extends ModuleWithSetup = ModuleWithSetup> = {
  modules: readonly TModule[]
  context: InitSetupContext
  env?: NodeJS.ProcessEnv
  invoke?: (
    mod: TModule,
    hook: NonNullable<ModuleSetupConfig['applyIntegrationPresets']>,
    context: InitSetupContext,
  ) => Promise<void>
}

export type RunModuleIntegrationPresetsResult = {
  applied: boolean
  executedModules: string[]
}

export async function runModuleIntegrationPresets<TModule extends ModuleWithSetup>(
  params: RunModuleIntegrationPresetsParams<TModule>,
): Promise<RunModuleIntegrationPresetsResult> {
  if (!shouldApplyIntegrationEnvPresets(params.context, params.env)) {
    return { applied: false, executedModules: [] }
  }
  const executedModules: string[] = []
  for (const mod of params.modules) {
    const hook = mod.setup?.applyIntegrationPresets
    if (!hook) continue
    if (params.invoke) {
      await params.invoke(mod, hook, params.context)
    } else {
      await hook(params.context)
    }
    executedModules.push(mod.id)
  }
  return { applied: true, executedModules }
}
