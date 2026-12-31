export type IntegrationScope = {
  organizationId: string
  tenantId: string
  /**
   * Optional per-user secret scoping. When set, credential lookups and writes
   * are scoped to a single user — used by per-user channels (Gmail, IMAP)
   * so two users on the same tenant don't share one row.
   *
   * When `undefined`/`null`, behaviour is unchanged — tenant-wide credentials
   * (e.g. shared Stripe/Akeneo API keys) keep working exactly as before.
   *
   * Stored on `IntegrationCredentials.user_id` (added 2026-05-26 by the email
   * integration spec). Backed by the partial unique index
   * `integration_credentials_user_lookup_idx` across integration, organization,
   * tenant, and user where `user_id IS NOT NULL AND deleted_at IS NULL`.
   */
  userId?: string | null
}

export type IntegrationCategory =
  | 'payment'
  | 'shipping'
  | 'data_sync'
  | 'communication'
  | 'webhook'
  | 'storage'
  | 'other'

export type IntegrationHubId =
  | 'payment_gateways'
  | 'shipping_carriers'
  | 'data_sync'
  | 'communication_channels'
  | 'webhook_endpoints'
  | 'storage_hubs'
  | string

export type CredentialFieldType =
  | 'text'
  | 'secret'
  | 'select'
  | 'boolean'
  | 'url'
  | 'oauth'
  | 'ssh_keypair'

export interface CredentialFieldOption {
  value: string
  label: string
  labelKey?: string
}

export interface CredentialFieldVisibleWhen {
  field: string
  equals: string | number | boolean
}

export interface IntegrationCredentialWebhookHelp {
  kind: 'webhook_setup'
  title: string
  summary: string
  endpointPath: string
  dashboardPathLabel: string
  steps: string[]
  events?: string[]
  localDevelopment?: {
    tunnelCommand: string
    publicUrlExample: string
    note?: string
  }
}

export interface IntegrationCredentialFieldBase {
  key: string
  label: string
  /** Optional i18n key resolved by the integrations detail page via `useT`. */
  labelKey?: string
  required?: boolean
  /**
   * Marks this field as part of the credential's remote destination (host, domain,
   * shop, region, tenantId, issuer, etc.). Changing any destination field requires
   * re-entering masked secret fields so stored secrets cannot be redirected.
   */
  destination?: boolean
  placeholder?: string
  placeholderKey?: string
  helpText?: string
  helpTextKey?: string
  helpDetails?: IntegrationCredentialWebhookHelp
  visibleWhen?: CredentialFieldVisibleWhen
}

export interface IntegrationCredentialFieldText extends IntegrationCredentialFieldBase {
  type: Extract<CredentialFieldType, 'text' | 'secret' | 'url'>
}

export interface IntegrationCredentialFieldBoolean extends IntegrationCredentialFieldBase {
  type: Extract<CredentialFieldType, 'boolean'>
}

export interface IntegrationCredentialFieldSelect extends IntegrationCredentialFieldBase {
  type: Extract<CredentialFieldType, 'select'>
  options: CredentialFieldOption[]
}

export interface IntegrationCredentialFieldOauth extends IntegrationCredentialFieldBase {
  type: Extract<CredentialFieldType, 'oauth'>
  authUrl?: string
  tokenUrl?: string
  scopes?: string[]
  clientIdField?: string
  clientSecretField?: string
}

export interface IntegrationCredentialFieldSshKeypair extends IntegrationCredentialFieldBase {
  type: Extract<CredentialFieldType, 'ssh_keypair'>
  algorithm?: 'ed25519' | 'rsa'
  rsaBits?: 2048 | 3072 | 4096
}

export type IntegrationCredentialField =
  | IntegrationCredentialFieldText
  | IntegrationCredentialFieldBoolean
  | IntegrationCredentialFieldSelect
  | IntegrationCredentialFieldOauth
  | IntegrationCredentialFieldSshKeypair

export interface IntegrationCredentialsSchema {
  fields: IntegrationCredentialField[]
}

export interface IntegrationHealthCheckConfig {
  service: string
}

export interface ApiVersionDefinition {
  id: string
  label: string
  status: 'stable' | 'deprecated' | 'experimental'
  default?: boolean
  changelog?: string
  deprecatedAt?: string
  sunsetAt?: string
  migrationGuide?: string
}

export interface IntegrationBundle {
  id: string
  title: string
  description: string
  icon?: string
  package?: string
  version?: string
  author?: string
  credentials: IntegrationCredentialsSchema
  healthCheck?: IntegrationHealthCheckConfig
}

export interface IntegrationDetailPageConfig {
  /**
   * UMES widget spot rendered on the integration detail page.
   * Widgets registered here can render inline blocks, grouped panels,
   * or additional tabs via `placement.kind`.
   */
  widgetSpotId?: string
  /**
   * Built-in tabs to hide for this integration detail page.
   * Provider modules can replace these with injected tabs using the same spot.
   */
  hiddenTabs?: IntegrationDetailBuiltInTab[]
  /**
   * Detail-page tab that holds the provider's Connect / Reconnect controls (a built-in tab id or
   * an injected tab id). The OAuth reauth banner links to `?tab=<connectTabId>` while that tab is
   * visible and the viewer holds `integrations.credentials.manage`.
   */
  connectTabId?: string
}

export type IntegrationDetailBuiltInTab =
  | 'credentials'
  | 'version'
  | 'health'
  | 'logs'
  | 'data-sync-schedule'

export interface IntegrationDefaultStateConfig {
  isEnabled?: boolean
}

export interface IntegrationDefinition {
  id: string
  title: string
  icon?: string
  buildExternalUrl?: (externalId: string) => string
  bundleId?: string
  apiVersions?: ApiVersionDefinition[]
  description?: string
  category?: IntegrationCategory | string
  hub?: IntegrationHubId
  providerKey?: string
  docsUrl?: string
  package?: string
  version?: string
  author?: string
  company?: string
  license?: string
  tags?: string[]
  detailPage?: IntegrationDetailPageConfig
  defaultState?: IntegrationDefaultStateConfig
  credentials?: IntegrationCredentialsSchema
  healthCheck?: IntegrationHealthCheckConfig
}

export interface ExternalIdEnrichment {
  _integrations: Record<string, ExternalIdMapping>
}

export interface ExternalIdMapping {
  externalId: string
  externalUrl?: string
  lastSyncedAt?: string
  syncStatus: 'synced' | 'pending' | 'error' | 'not_synced'
}

type IntegrationRegistryState = {
  integrations: Map<string, IntegrationDefinition>
  bundles: Map<string, IntegrationBundle>
}

const GLOBAL_INTEGRATION_REGISTRY_KEY = '__openMercatoIntegrationRegistry__' as const

type GlobalIntegrationRegistry = typeof globalThis & {
  [GLOBAL_INTEGRATION_REGISTRY_KEY]?: IntegrationRegistryState
}

function getIntegrationRegistryState(): IntegrationRegistryState {
  const globalRegistry = globalThis as GlobalIntegrationRegistry
  if (!globalRegistry[GLOBAL_INTEGRATION_REGISTRY_KEY]) {
    globalRegistry[GLOBAL_INTEGRATION_REGISTRY_KEY] = {
      integrations: new Map<string, IntegrationDefinition>(),
      bundles: new Map<string, IntegrationBundle>(),
    }
  }
  return globalRegistry[GLOBAL_INTEGRATION_REGISTRY_KEY]
}

export function registerIntegration(definition: IntegrationDefinition): void {
  getIntegrationRegistryState().integrations.set(definition.id, definition)
}

export function registerIntegrations(definitions: IntegrationDefinition[]): void {
  const registry = getIntegrationRegistryState().integrations
  for (const definition of definitions) {
    registry.set(definition.id, definition)
  }
}

export function registerBundle(bundle: IntegrationBundle): void {
  getIntegrationRegistryState().bundles.set(bundle.id, bundle)
}

export function registerBundles(bundles: IntegrationBundle[]): void {
  const registry = getIntegrationRegistryState().bundles
  for (const bundle of bundles) {
    registry.set(bundle.id, bundle)
  }
}

export function clearRegisteredIntegrations(): void {
  const registry = getIntegrationRegistryState()
  registry.integrations.clear()
  registry.bundles.clear()
}

export function getIntegration(integrationId: string): IntegrationDefinition | undefined {
  return getIntegrationRegistryState().integrations.get(integrationId)
}

export function getAllIntegrations(): IntegrationDefinition[] {
  return Array.from(getIntegrationRegistryState().integrations.values())
}

export function getBundle(bundleId: string): IntegrationBundle | undefined {
  return getIntegrationRegistryState().bundles.get(bundleId)
}

export function getAllBundles(): IntegrationBundle[] {
  return Array.from(getIntegrationRegistryState().bundles.values())
}

export function getBundleIntegrations(bundleId: string): IntegrationDefinition[] {
  return Array.from(getIntegrationRegistryState().integrations.values()).filter((integration) => integration.bundleId === bundleId)
}

export function resolveIntegrationCredentialsSchema(integrationId: string): IntegrationCredentialsSchema | undefined {
  const registry = getIntegrationRegistryState()
  const definition = registry.integrations.get(integrationId)
  if (!definition) return undefined

  if (definition.credentials && definition.credentials.fields.length > 0) {
    return definition.credentials
  }

  if (!definition.bundleId) return definition.credentials
  return registry.bundles.get(definition.bundleId)?.credentials
}

export function getIntegrationTitle(integrationId: string): string {
  return getIntegrationRegistryState().integrations.get(integrationId)?.title ?? integrationId
}

export const LEGACY_INTEGRATION_DETAIL_TABS_SPOT_ID = 'integrations.detail:tabs'

export function buildIntegrationDetailWidgetSpotId(integrationId: string): string {
  return `integrations.detail:${integrationId}`
}
