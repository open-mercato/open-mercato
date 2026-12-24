// Central place to enable modules and their source.
// - id: module id (plural snake_case; special cases: 'auth')
// - from: '@open-mercato/core' | '@app' | custom alias/path in future
// - overrides: optional unified per-app override surface — replace or
//   disable any contract a module presents: AI, routes, events, workers,
//   widgets, notifications, interceptors, setup, ACL, DI, encryption, etc.
//   See `.ai/specs/implemented/2026-05-04-modules-ts-unified-overrides.md` and
//   `apps/docs/docs/framework/modules/overrides.mdx`.
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import type { ModuleOverrides } from '@open-mercato/shared/modules/overrides'
import { officialModuleEntries } from './official-modules.generated'

export type ModuleEntry = {
  id: string
  from?: '@open-mercato/core' | '@app' | string
  locator?: string
  packageName?: string
  overrides?: ModuleOverrides
}

/**
 * Copyable examples for every wired `entry.overrides` domain.
 *
 * This object is intentionally not assigned to any enabled module. Use it as
 * a reference when a downstream app needs to disable or replace contracts
 * from a package-backed module without editing that module's source.
 */
export const moduleOverrideExamples: ModuleOverrides = {
  ai: {
    agents: { 'catalog.catalog_assistant': null },
    tools: { inbox_ops_accept_action: null },
    extensions: [], // additive AiAgentExtension[]; do not use null-map semantics
  },
  routes: {
    api: { 'DELETE /api/example/items': null },
    pages: { '/backend/example/reports': null },
  },
  events: {
    subscribers: { 'example.todo.audit': null },
  },
  workers: { 'example:sync': null },
  widgets: {
    injection: { 'example.sidebar': null },
    components: { 'page:/backend/example': null },
    dashboard: { 'example.kpi': null },
  },
  notifications: {
    types: { 'example.notice': null },
    handlers: { 'example.notice.toast': null },
  },
  interceptors: { 'example.items.interceptor': null },
  commandInterceptors: { 'example.command.interceptor': null },
  enrichers: { 'example.items.enricher': null },
  guards: { 'example.backend.guard': null },
  cli: { 'example seed': null },
  setup: {
    seedExamples: false,
  },
  acl: {
    features: { 'example.manage': null },
  },
  di: { exampleService: null },
  encryption: {
    maps: { 'example:item': null },
  },
  nav: {
    // Prepends sidebar nav group ids ahead of the built-in ordering; unnamed groups keep their
    // current position. Applied beneath role and per-user sidebar preferences.
    groupOrder: ['example.nav.group'],
  },
}

export const enabledModules: ModuleEntry[] = [
  { id: 'dashboards', from: '@open-mercato/core' },
  { id: 'auth', from: '@open-mercato/core' },
  { id: 'directory', from: '@open-mercato/core' },
  { id: 'customers', from: '@open-mercato/core' },
  // customer_groups (Release 2 part 1 — .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md
  // §14 Phase 1-2). The scaffold neither installs nor enables it by default:
  // enabling it here makes the scaffold ship the module's fact-sheet, which the
  // `every module fact-sheet a scaffold ships is required by at least one catalog case`
  // guard (packages/create-app/src/lib/module-facts-build.test.ts) then requires a
  // dedicated AI-harness case for — authoring one means running the full
  // om-refresh-standalone-harness / om-evolve-harness workflow (live agentic release-suite
  // evaluation, a knowledge-change manifest, etc.), which is its own explicitly-authorized
  // task, not a one-line edit. Enabling is therefore a maintainer call about that harness
  // work, like the other opt-in modules below. To enable it in an app, first run
  // yarn add @open-mercato/customer-groups, then uncomment the registration.
  // { id: 'customer_groups', from: '@open-mercato/customer-groups' },
  { id: 'perspectives', from: '@open-mercato/core' },
  { id: 'entities', from: '@open-mercato/core' },
  { id: 'configs', from: '@open-mercato/core' },
  { id: 'query_index', from: '@open-mercato/core' },
  { id: 'audit_logs', from: '@open-mercato/core' },
  { id: 'attachments', from: '@open-mercato/core' },
  { id: 'catalog', from: '@open-mercato/core' },
  { id: 'sales', from: '@open-mercato/core' },
  { id: 'warranty_claims', from: '@open-mercato/core' },
  { id: 'wms', from: '@open-mercato/core' },
  { id: 'wms_sales', from: '@open-mercato/core' },
  { id: 'wms_customers', from: '@open-mercato/core' },
  // Availability contract, policy module, and provider registry (Phase 1+2).
  // Not installed by the scaffold and stays commented out in the template until
  // standalone-harness coverage lands: no case in
  // packages/create-app/agentic/shared/ai/harness/cases.json lists
  // .ai/guides/modules/availability/index.md in context.required, so enabling it
  // here trips packages/create-app/src/lib/module-facts-build.test.ts ('every
  // module fact-sheet a scaffold ships is required by at least one catalog
  // case'). Run the om-refresh-standalone-harness skill to add that coverage,
  // then enable it in the template. To enable it in an app, first run
  // yarn add @open-mercato/availability, then uncomment the registration.
  // { id: 'availability', from: '@open-mercato/availability' },
  // Ecommerce store module (.ai/specs/SPEC-029-2026-02-17-ecommerce-storefront-module.md).
  // Stays commented out with customer_groups, which it requires, and availability, which it
  // integrates with when enabled, until
  // the module-sets `commerce` preset (.ai/specs/2026-09-29-module-sets-for-standalone-apps.md
  // Phase 3) enables the suite together with its standalone-harness coverage. To enable it
  // in an app, first run yarn add @open-mercato/ecommerce, then uncomment the registration.
  // { id: 'ecommerce', from: '@open-mercato/ecommerce' },
  // Promotions engine (.ai/specs/SPEC-055-2026-02-23-promotions-module.md Phases 1-3):
  // rule-condition trees, promotional codes, and cart effect resolution. Stays commented out
  // with customer_groups and ecommerce above until
  // the module-sets `commerce` preset (.ai/specs/2026-09-29-module-sets-for-standalone-apps.md
  // Phase 3) enables the suite together with its standalone-harness coverage: no case in
  // packages/create-app/agentic/shared/ai/harness/cases.json lists
  // .ai/guides/modules/promotions/index.md in context.required, so enabling it here trips
  // packages/create-app/src/lib/module-facts-build.test.ts ('every module fact-sheet a
  // scaffold ships is required by at least one catalog case'). Run the
  // om-refresh-standalone-harness skill to add that coverage, then enable it in the template.
  // To enable it in an app, first run yarn add @open-mercato/promotions, then uncomment the
  // registration.
  // { id: 'promotions', from: '@open-mercato/promotions' },
  // Channel-agnostic basket module (.ai/specs/2026-08-14-cart-module.md Phases 1-3): priced
  // lines, promotions, totals, and token-bound public access. Requires catalog, sales,
  // customer_groups and promotions (packages/cart/src/modules/cart/index.ts's own
  // `requires`). Stays commented out with customer_groups and promotions above until
  // the module-sets `commerce` preset (.ai/specs/2026-09-29-module-sets-for-standalone-apps.md
  // Phase 3) enables the suite together with its standalone-harness coverage: no case in
  // packages/create-app/agentic/shared/ai/harness/cases.json lists
  // .ai/guides/modules/cart/index.md in context.required, so enabling it here trips
  // packages/create-app/src/lib/module-facts-build.test.ts ('every module fact-sheet a
  // scaffold ships is required by at least one catalog case'). Run the
  // om-refresh-standalone-harness skill to add that coverage, then enable it in the template.
  // To enable it in an app, first run yarn add @open-mercato/cart, then uncomment the
  // registration.
  // { id: 'cart', from: '@open-mercato/cart' },
  // Staff-authored priced proposals on a buyer's basket, accepted as a cart merge
  // (.ai/specs/2026-09-22-assisted-selling.md). Requires cart. Stays commented out with cart
  // above until the module-sets `commerce` preset enables the suite together with its
  // standalone-harness coverage: no case in
  // packages/create-app/agentic/shared/ai/harness/cases.json lists
  // .ai/guides/modules/assisted_selling/index.md in context.required, so enabling it here
  // trips packages/create-app/src/lib/module-facts-build.test.ts ('every module fact-sheet a
  // scaffold ships is required by at least one catalog case'). Run the
  // om-refresh-standalone-harness skill to add that coverage, then enable it in the template.
  // To enable it in an app, first run yarn add @open-mercato/assisted-selling, then uncomment
  // the registration.
  // { id: 'assisted_selling', from: '@open-mercato/assisted-selling' },
  { id: 'api_keys', from: '@open-mercato/core' },
  { id: 'devices', from: '@open-mercato/core' },
  { id: 'dictionaries', from: '@open-mercato/core' },
  { id: 'content', from: '@open-mercato/content' },
  { id: 'onboarding', from: '@open-mercato/onboarding' },
  { id: 'api_docs', from: '@open-mercato/core' },
  { id: 'business_rules', from: '@open-mercato/core' },
  { id: 'feature_toggles', from: '@open-mercato/core' },
  { id: 'workflows', from: '@open-mercato/core' },
  { id: 'search', from: '@open-mercato/search' },
  { id: 'currencies', from: '@open-mercato/core' },
  { id: 'finance_previews', from: '@app' },
  // General Ledger core engine — stays disabled in the scaffold until its
  // module fact-sheet gains catalog coverage (run the
  // om-refresh-standalone-harness skill to add it, then enable this line).
  // Tracked in TEMPLATE_COMMENTED_MODULES (scripts/template-sync.ts) as a
  // deliberate divergence, not drift. To enable it in an app, first run
  // yarn add @open-mercato/ledger, then uncomment the registration.
  // { id: 'ledger', from: '@open-mercato/ledger' },
  // Sales Invoice GL Posting — requires the General Ledger above, so it stays
  // disabled in the scaffold while ledger is. Tracked in TEMPLATE_COMMENTED_MODULES
  // (scripts/template-sync.ts) as a deliberate divergence, not drift. To enable it
  // in an app, first run yarn add @open-mercato/ledger, then uncomment the registration.
  // { id: 'ledger_invoices', from: '@open-mercato/ledger' },
  // Journal Entry Line Dimensions — tags on posted ledger lines. Requires
  // ledger, so it stays disabled here while ledger is. Tracked in
  // TEMPLATE_COMMENTED_MODULES (scripts/template-sync.ts) as a deliberate
  // divergence, not drift. To enable it in an app, first run
  // yarn add @open-mercato/ledger, then uncomment the registration.
  // { id: 'ledger_dimensions', from: '@open-mercato/ledger' },
  // Ledger Posting Rules — cost centres and default account rules. Requires
  // ledger and ledger_dimensions, so it stays disabled here while they are.
  // Tracked in TEMPLATE_COMMENTED_MODULES (scripts/template-sync.ts) as a
  // deliberate divergence, not drift. To enable it in an app, first run
  // yarn add @open-mercato/ledger, then uncomment the registration.
  // { id: 'ledger_posting_rules', from: '@open-mercato/ledger' },
  { id: 'planner', from: '@open-mercato/core' },
  { id: 'resources', from: '@open-mercato/core' },
  { id: 'staff', from: '@open-mercato/core' },
  { id: 'events', from: '@open-mercato/events' },
  { id: 'notifications', from: '@open-mercato/core' },
  { id: 'progress', from: '@open-mercato/core' },
  { id: 'integrations', from: '@open-mercato/core' },
  { id: 'data_sync', from: '@open-mercato/core' },
  { id: 'sync_excel', from: '@open-mercato/core' },
  { id: 'messages', from: '@open-mercato/core' },
  // Communication channels hub (SPEC-045d) — bridges external chat/email channels
  // (Slack, WhatsApp, Email) to the unified Messages inbox. Provider packages
  // (channel-slack, channel-whatsapp, future email providers) register adapters here.
  { id: 'communication_channels', from: '@open-mercato/core' },
  // Optional Calendar Sync Hub (MIT OSS, .ai/specs/2026-11-19-calendar-sync-hub-google-calendar.md).
  // Stays commented out in the scaffold until standalone-harness coverage lands
  // (packages/create-app/src/lib/module-facts-build.test.ts). To enable it in an app,
  // first run yarn add @open-mercato/calendar-sync, then uncomment the registration.
  // { id: 'calendar_sync', from: '@open-mercato/calendar-sync' },
  // Push notification rails — `push` delivery strategy + delivery log + send-push worker.
  // Fans out to `devices` tokens and sends through the `communication_channels` hub.
  { id: 'push_notifications', from: '@open-mercato/core' },
  { id: 'phone_calls', from: '@open-mercato/core' },
  { id: 'ai_assistant', from: '@open-mercato/ai-assistant' },
  // agent_orchestrator moved to the enterprise catalog — enabled below behind
  // OM_ENABLE_ENTERPRISE_MODULES + OM_ENABLE_ENTERPRISE_MODULES_AGENTS.
  { id: 'translations', from: '@open-mercato/core' },
  { id: 'scheduler', from: '@open-mercato/scheduler' },
  // To enable Inbox Ops, run yarn add @open-mercato/inbox-ops, then uncomment the registration.
  // { id: 'inbox_ops', from: '@open-mercato/inbox-ops' },
  { id: 'payment_gateways', from: '@open-mercato/core' },
  { id: 'checkout', from: '@open-mercato/checkout' },
  { id: 'documents', from: '@open-mercato/documents' },
  { id: 'gateway_stripe', from: '@open-mercato/gateway-stripe' },
  // Autopay hosted-redirect PLN payment gateway. The package ships with the
  // scaffold but stays disabled by default: the hosted-session redirect
  // transport has not been verified against a live Autopay sandbox (see
  // .ai/specs/2026-09-10-autopay-hosted-pln-payment-sessions.md). Enabling it
  // here is a deliberate follow-up once that is resolved, not a one-line edit.
  // { id: 'gateway_autopay', from: '@open-mercato/gateway-autopay' },
  // Tpay payment gateway (.ai/specs/2026-08-01-tpay-hosted-pln-payment-sessions.md).
  // The package ships with the scaffold as an opt-in provider. Enabling it by
  // default makes the scaffold ship the module's fact-sheet, which then needs an
  // AI-harness evaluation case (packages/create-app/src/lib/module-facts-build.test.ts),
  // so enabling is a maintainer call, not a one-line edit.
  // { id: 'gateway_tpay', from: '@open-mercato/gateway-tpay' },
  // Per-user email channels for the Communications Hub (SPEC-045d / email
  // integration spec). Each provider package registers its `ChannelAdapter`
  // at import time via `setup.ts`; the hub picks them up by `providerKey`.
  { id: 'channel_resend', from: '@open-mercato/channel-resend' },
  { id: 'channel_ses', from: '@open-mercato/channel-ses' },
  { id: 'channel_smtp', from: '@open-mercato/channel-smtp' },
  { id: 'channel_imap', from: '@open-mercato/channel-imap' },
  { id: 'channel_gmail', from: '@open-mercato/channel-gmail' },
  { id: 'channel_ms365', from: '@open-mercato/channel-ms365' },
  // Mobile push providers for the push_notifications channel. Each registers a
  // `push` ChannelAdapter at import time; the push delivery strategy routes each
  // device to the channel whose providerKey matches its push_provider.
  { id: 'channel_apns', from: '@open-mercato/channel-apns' },
  { id: 'channel_expo', from: '@open-mercato/channel-expo' },
  { id: 'channel_fcm', from: '@open-mercato/channel-fcm' },
  // Optional Discord bot channel (SPEC 2026-06-19). To enable it, first run
  // yarn add @open-mercato/channel-discord, then uncomment the registration.
  // { id: 'channel_discord', from: '@open-mercato/channel-discord' },
  { id: 'sync_akeneo', from: '@open-mercato/sync-akeneo' },
  // GUS REGON company lookup by NIP (.ai/specs/2026-10-12-gus-regon-company-lookup.md).
  // The package ships with the scaffold as an opt-in provider. Enabling it by
  // default makes the scaffold ship the module's fact-sheet, which then needs an
  // AI-harness evaluation case (packages/create-app/src/lib/module-facts-build.test.ts),
  // so enabling is a maintainer call, not a one-line edit.
  // { id: 'gus_regon', from: '@open-mercato/gus-regon' },
  { id: 'tillio', from: '@open-mercato/tillio' },
  { id: 'shipping_carriers', from: '@open-mercato/core' },
  // InPost shipping carrier provider for the shipping_carriers hub. It stays
  // disabled in the scaffold for the same reason as forms below: a module enabled
  // in the template ships a generated fact sheet that the standalone AI harness
  // must cover with an evaluation case (src/lib/module-facts-build.test.ts), so
  // enabling it is a maintainer call that follows
  // .ai/skills/om-refresh-standalone-harness/SKILL.md. Install
  // @open-mercato/carrier-inpost and uncomment the line to use it.
  // { id: 'carrier_inpost', from: '@open-mercato/carrier-inpost' },
  { id: 'eudr', from: '@open-mercato/core' },
  { id: 'webhooks', from: '@open-mercato/webhooks' },
  // Guided tours (.ai/specs/2026-12-10-guided-tours-module.md). The package ships
  // as an opt-in module and stays disabled in the scaffold: a module enabled in the
  // template ships a generated fact sheet that the standalone AI harness must cover
  // with an evaluation case (src/lib/module-facts-build.test.ts), so enabling it is
  // a maintainer call. Install @open-mercato/guided-tours and uncomment the line.
  // { id: 'guided_tours', from: '@open-mercato/guided-tours' },
  // Same-origin OTLP proxy for browser RUM spans; inert unless
  // TELEMETRY_BROWSER_ENABLED is set alongside an active telemetry backend.
  { id: 'telemetry', from: '@open-mercato/telemetry' },
  { id: 'customer_accounts', from: '@open-mercato/core' },
  { id: 'portal', from: '@open-mercato/core' },
  // Audit-grade questionnaire/form primitive. The module ships with the scaffold
  // but stays disabled by default, because enabling it here is a governed change
  // rather than a one-line edit: a module enabled in the template gets a
  // generated fact sheet, which `selectModuleFactSheets` then requires an
  // evaluation case for in the standalone AI harness
  // (src/lib/module-facts-build.test.ts, 'every default-controller module fact is
  // exercised by the evaluation catalog'). Adding that case means re-pinning the
  // catalog count in cases.schema.json, validators.json, two test literals and
  // three docs, and re-running the live `harness:release` certification whose
  // results those docs record — see
  // .ai/skills/om-refresh-standalone-harness/SKILL.md step 9. Enabling is
  // therefore a maintainer call that follows that skill.
  // { id: 'forms', from: '@open-mercato/core' },
]

if (parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)) {
  enabledModules.push({ id: 'ratelimit_probe', from: '@app' })
}

// Official modules activated via official-modules.json / official-modules.local.json
// (managed by `yarn official-modules`; backed by the external/official-modules submodule).
for (const entry of officialModuleEntries) {
  if (!enabledModules.some((existing) => existing.id === entry.id)) enabledModules.push(entry)
}

if (enabledModules.some((entry) => entry.id === 'example')) {
  enabledModules.push({ id: 'example_customers_sync', from: '@app' })
}

if (parseBooleanWithDefault(process.env.OM_ENABLE_STORAGE_S3, false)) {
  enabledModules.push({ id: 'storage_s3', from: '@open-mercato/storage-s3' })
}

if (parseBooleanWithDefault(process.env.OM_ENABLE_PRODUCT_CONFIGURATOR, false)) {
  enabledModules.push({ id: 'product_configurator', from: '@open-mercato/product-configurator' })
}

const enterpriseModulesEnabled = parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false)
const enterpriseSsoEnabled = parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_SSO, false)
const enterpriseSecurityEnabled = parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_SECURITY, false)
const enterpriseAgentsEnabled = parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_AGENTS, false)

if (parseBooleanWithDefault(process.env.OM_TENANT_RLS, false) && !enterpriseModulesEnabled) {
  throw new Error('[internal] OM_TENANT_RLS requires enterprise modules to be enabled before generation and startup')
}

if (enterpriseModulesEnabled) {
  enabledModules.push(
    { id: 'tenant_boundaries', from: '@open-mercato/enterprise' },
    { id: 'record_locks', from: '@open-mercato/enterprise' },
    { id: 'system_status_overlays', from: '@open-mercato/enterprise' },
    { id: 'database_usage', from: '@open-mercato/enterprise' },
    { id: 'maintenance', from: '@open-mercato/enterprise' },
    { id: 'branding_profiles', from: '@open-mercato/enterprise' },
  )
}

if (enterpriseModulesEnabled && enterpriseSsoEnabled) {
  enabledModules.push({ id: 'sso', from: '@open-mercato/enterprise' })
}

if (enterpriseModulesEnabled && enterpriseSecurityEnabled) {
  enabledModules.push({ id: 'security', from: '@open-mercato/enterprise' })
}

if (enterpriseModulesEnabled && enterpriseAgentsEnabled) {
  enabledModules.push({ id: 'agent_orchestrator', from: '@open-mercato/enterprise' })
  // Example app module: shows how to declare an Agent Orchestrator agent from a
  // brand-new module (see apps/mercato/src/modules/agent_examples/README.md).
  // It imports the orchestrator SDK, so it is only enabled alongside it.
  enabledModules.push({ id: 'agent_examples', from: '@app' })
}

if (enterpriseModulesEnabled && enterpriseAgentsEnabled && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS, false)) {
  enabledModules.push({ id: 'elevenlabs', from: '@open-mercato/enterprise-elevenlabs' })
}

if (enterpriseModulesEnabled && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS, false)) {
  enabledModules.push({ id: 'backups', from: '@open-mercato/enterprise' })
}

if (enterpriseModulesEnabled && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_APM, false)) {
  enabledModules.push({ id: 'apm', from: '@open-mercato/enterprise' })
}

if (enterpriseModulesEnabled && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT, true)) {
  enabledModules.push({ id: 'data_exit', from: '@open-mercato/enterprise' })
}

if (enterpriseModulesEnabled && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_PRIVACY, true)) {
  enabledModules.push({ id: 'privacy', from: '@open-mercato/enterprise' })
}

if (enterpriseModulesEnabled && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_ENCRYPTION_KEYS, true)) {
  enabledModules.push({ id: 'encryption_keys', from: '@open-mercato/enterprise' })
}

// Optional Enterprise Google Calendar provider for the OSS calendar_sync hub.
// Requires an Enterprise license, @open-mercato/enterprise-channel-google-calendar,
// and OM_ENABLE_ENTERPRISE_MODULES=true.
// if (enterpriseModulesEnabled) {
//   enabledModules.push(
// { id: 'channel_google_calendar', from: '@open-mercato/enterprise-channel-google-calendar' },
//   )
// }
