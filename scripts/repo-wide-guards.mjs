#!/usr/bin/env node
/**
 * Repo-wide guard runner.
 *
 * Most package tests are package-scoped: they only read files inside their own workspace, so
 * CI's dependency-graph filter (`yarn turbo run test --filter=[origin/<base>]...`) correctly
 * skips them when the package is untouched. A handful of tests are the opposite — repo-wide
 * audits that deliberately scan OTHER packages, `apps/`, or `scripts/`. The turbo filter
 * selects packages, not paths, so a PR touching only `scripts/` (or only `apps/`) selects no
 * owning package and those audits never run; the violation then surfaces on the post-merge
 * unfiltered `yarn test` and turns the base branch red for everyone (#4527, #4534 — the same
 * shape as the create-app parity guards in #3779 and the zero-match filter in #4472).
 *
 * This module is the single enumeration of those audits. CI runs it unconditionally so a
 * `scripts/`-only violation fails its own PR, and `scripts/__tests__/repo-wide-guards.test.mjs`
 * keeps the enumeration honest: every listed path must exist, and every test that reaches
 * outside its own package must be classified here — either as a guard to run, or as a
 * documented exception.
 *
 * Adding a test that reads files outside its own package? Add it to `REPO_WIDE_GUARDS` (or to
 * `CROSS_PACKAGE_EXCEPTIONS` with a reason if it must not run on every PR).
 *
 * Usage:
 *   node scripts/repo-wide-guards.mjs          # run every enumerated guard (exit 1 on failure)
 *   node scripts/repo-wide-guards.mjs --list   # print the enumeration without running it
 *
 * Yarn shortcut: `yarn test:repo-wide-guards`
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import spawn from 'cross-spawn'

import { resolveProjectBinary, resolveSpawnCommand } from './dev-spawn-utils.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

/**
 * The repo-wide audits, grouped by the workspace that hosts them. One jest run per workspace
 * keeps the whole set in the seconds range (~10 s in total), so it can stay on the common PR path.
 */
export const REPO_WIDE_GUARDS = [
  {
    workspace: '@open-mercato/core',
    workspaceDir: 'packages/core',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/__tests__/api-server-error-responses.test.ts',
        scans: 'every apps/* and packages/* api/ route — catch blocks returning 5xx responses built from raw exception messages (#11206)',
      },
      {
        path: 'src/modules/catalog/__tests__/crud-review-fixes.test.ts',
        scans: 'all package routes and commands for missing entity change marks on indexed CRUD mutations (#12554)',
      },
      {
        path: 'src/__tests__/legacy-mutation-guard-imports.test.ts',
        scans: 'packages and apps — production imports of the deprecated mutation guard helpers (#11199)',
      },
      {
        path: 'src/__tests__/redis-key-prefix-gate.test.ts',
        scans: 'packages, apps and scripts — production bullmq imports must build options through bullMQOptions (REDIS_KEY_PREFIX)',
      },
      {
        path: 'src/__tests__/auth-null-command-context.test.ts',
        scans: 'every apps/* and packages/* src root and the create-app template — `auth: null` command contexts without a tenant id outside the allowlist (KMS-unavailable policy Phase 2)',
      },
      {
        path: 'src/__tests__/encryption-is-enabled-gate.test.ts',
        scans: 'every apps/* and packages/* src root — `isEnabled()` gates in front of encrypt paths outside the classified allowlist (KMS-unavailable policy Phase 2)',
      },
      {
        path: 'src/__tests__/encryption-key-getter-callers.test.ts',
        scans: 'every apps/* and packages/* src root, the create-app template and scripts/ — calls of the deprecated tenant key getters outside the allowlist',
      },
      {
        path: 'src/__tests__/read-scope-constructors.test.ts',
        scans: 'packages and apps sources plus the create-app template — ReadScope constructors: readScopeUnsafe outside its two allowlisted importers, lib/testing/readScope in production code or re-exported from a barrel, systemScope imported under a module api/ directory',
      },
      {
        path: 'src/__tests__/di-classic-proxy.test.ts',
        scans: 'module DI registrations across packages, host apps and the create-app template — CLASSIC factories require PROXY for destructuring',
      },
      {
        path: 'src/__tests__/event-namespace-ownership.test.ts',
        scans: 'first-party module events across packages, apps and the create-app template — event IDs use their owning module prefix',
      },
      {
        path: 'src/__tests__/explicit-sort-comparators.test.ts',
        scans: 'every packages/*/src root plus scripts/ — sort calls without an explicit comparator (#3620)',
      },
      {
        path: 'src/__tests__/alert-duplicate-icon-coverage.test.ts',
        scans: 'every packages/*/src root — duplicated alert icons',
      },
      {
        path: 'src/__tests__/auth-onboarding-feedback-ds-tokens.test.ts',
        scans: 'packages/core and packages/onboarding frontends — hardcoded status colors (#3165)',
      },
      {
        path: 'src/modules/auth/__tests__/acl-feature-catalog.i18n.test.ts',
        scans: 'every packages/* and apps/mercato module acl.ts — localized ACL feature catalog coverage and English title drift (#5500)',
      },
      {
        path: 'src/modules/customers/commands/__tests__/emailThreadSummaries.test.ts',
        scans: 'packages and apps — ensures customers.email_thread_summary.create stays excluded from unattended workflow/scheduler/agent allowlists (#13163)',
      },
      {
        path: 'src/modules/entities/lib/__tests__/entityAcl.firstPartyCoverage.test.ts',
        scans: 'first-party entity and ACL declarations across packages and apps — relation target permissions (#9106)',
      },
      {
        path: 'src/__tests__/feature-policy-authorization-coverage.test.ts',
        scans: 'server runtime roots across packages and app templates — low-level ACL authorization bypasses',
      },
      {
        path: 'src/__tests__/declared-feature-guards.test.ts',
        scans: 'packages, apps, and the create-app template — feature guard literals resolve to declared ACL features (#11192)',
      },
      {
        path: 'src/__tests__/command-replay-authorization-coverage.test.ts',
        scans: 'apps/mercato, packages/*, and packages/create-app/template — every undoable/redoable CommandHandler declares a valid replayAuthorization policy, every referenced feature exists in a module acl.ts, and makeCrudRoute / custom-route / route-less command inventories maintain two-way parity (#10694, #13937)',
      },
      {
        path: 'src/__tests__/license-metadata-consistency.test.ts',
        scans: 'git-tracked files repo-wide — enterprise license headers',
      },
      {
        path: 'src/__tests__/types-dependency-classification.test.ts',
        scans: 'git-tracked files repo-wide — @types placement across workspace manifests',
      },
      {
        path: 'src/__tests__/optimistic-lock-ui-coverage-workspace.test.ts',
        scans: 'every packages/*/src/modules tree — optimistic-lock UI coverage',
      },
      {
        path: 'src/__tests__/optimistic-lock-command-coverage.test.ts',
        scans: 'every packages/*/src/modules tree — optimistic-lock command coverage',
      },
      {
        path: 'src/__tests__/backend-page-route-params.test.ts',
        scans: 'every packages/*/src/modules and apps/*/src/modules backend page — route ids read from the `params` prop rather than `useParams()`, which the /backend/[...slug] catch-all never populates with an id (#5600)',
      },
      {
        path: 'src/__tests__/notification-channel-eligibility.test.ts',
        scans: 'every module-root notification catalogue under packages and apps — explicit delivery-channel eligibility (#5495)',
      },
      {
        path: 'src/modules/notifications/__tests__/category-labels-coverage.test.ts',
        scans: 'every non-enterprise packages/* and apps/* module notifications.ts and i18n dictionary — a translated notifications.categories.<key> heading for every resolved category (#7089)',
      },
      {
        path: 'src/__tests__/dictionary-key-schema-coverage.test.ts',
        scans: 'every packages/*/src/modules tree plus the apps/mercato and create-app template module roots — dictionary key literals that the create route\'s dictionaryKeySchema would reject',
      },
      {
        path: 'src/__tests__/moved-ecommerce-modules-compat.test.ts',
        scans: 'packages/cart, packages/promotions, packages/ecommerce, packages/customer-groups, packages/availability and packages/assisted-selling sources — the deprecated core re-export shims, explicit exports and optional peers still resolve to the moved eCommerce modules',
      },
      {
        path: 'src/modules/__tests__/crud-indexer-config.test.ts',
        scans: 'packages/ and apps/ — CRUD indexer configuration',
      },
      {
        path: 'src/modules/dashboards/__tests__/generative-format-boundary.test.ts',
        scans: 'packages/ and apps/ sources and workspace manifests — the generated-view format stays internal to the dashboards module',
      },
      {
        path: 'src/modules/portal/__tests__/boundaryNavigation.test.ts',
        scans: 'every portal source tree under packages/ and apps/ — boundary-crossing portal navigations must be full page loads. The rule exists because the portal (frontend) layout sits above [...slug], so a client-side navigation across the public/authenticated line leaves the previous side\'s chrome painted over the new page (#5678). The guard lives in core while the call sites it protects include packages/ui (the portal shell and hooks) and any module contributing portal pages, so the turbo filter would skip it on exactly the PRs that break it (#5958).',
      },
      {
        path: 'src/modules/customer_accounts/__tests__/session-issuance-guard.test.ts',
        scans: 'every packages/*/src root — customer session issuance call sites',
      },
      {
        path: 'src/modules/design_system/gallery/__tests__/gallery-coverage.test.ts',
        scans: 'packages/ui/src/primitives — design-system gallery coverage',
      },
      {
        path: 'src/modules/design_system/gallery/__tests__/inventory-parity.test.ts',
        scans: 'packages/create-app/scripts/design-system-sources.mjs and its derived inventory asset — the only guard that compares the runtime gallery registry against the statically derived inventory, so a reader change that silently under-reports a family is caught here and nowhere else. It lives in core while the reader lives in create-app, and core is a dependency of create-app rather than a dependent, so the turbo filter never selects it for a reader-only PR (#4991).',
      },
      {
        path: 'src/__tests__/privacy-table-coverage.test.ts',
        scans: 'every packages/*/src/modules and create-app template migration snapshot — every database table must be claimed in privacy.ts, exempt with a reason, or baselined within MAX_BASELINE_TABLES (#10673)',
      },
      {
        path: 'src/modules/query_index/__tests__/pg-schema-isolation.test.ts',
        scans: 'every packages/* PostgreSQL integration test — unsafe drops of production-named tables without ephemeral schema isolation (#12038)',
      },
      {
        path: 'src/__tests__/search-token-sql-boundary.test.ts',
        scans: 'every packages/*/src and apps/mercato/src — operational search_tokens SQL stays in @open-mercato/search-token-provider-postgres, config.ts stays browser-safe, and provider package has zero Mercato runtime back-edges',
      },
      {
        path: 'src/__tests__/gdpr-enterprise-inert.test.ts',
        scans: 'OSS and Enterprise modules across packages/* and apps/* — Enterprise GDPR features stay inert when Enterprise modules are disabled (#11961)',
      },
      {
        path: 'src/__tests__/route-auth-org-id-coverage.test.ts',
        scans: 'every packages/*/src/modules/*/api tree and hardened scope helpers — direct auth.orgId, resolveActiveOrganizationId(auth), and resolveOrganizationScopeFilter(scope, auth) bypasses (#13899)',
      },
      {
        path: 'src/modules/api_keys/__tests__/route-key-creation.test.ts',
        scans: 'every packages/*/src/modules and apps/mercato api/ route file — API keys are created through a command instead of directly (#15228)',
      },
    ],
  },
  {
    workspace: '@open-mercato/cli',
    workspaceDir: 'packages/cli',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/lib/__tests__/init-secrets.test.ts',
        scans: 'starters/docker and packages/create-app/template full-app Compose defaults — production bootstrap credential safety (#7809)',
      },
      {
        path: 'src/lib/__tests__/agentic-setup.privacy-parity.test.ts',
        scans: 'packages/cli and packages/create-app agentic setup templates — privacy & data-exit guidance parity across generated agentic assets (#11961)',
      },
      {
        path: 'src/__tests__/documented-queue-subcommands.test.ts',
        scans: 'apps/docs/docs/**/*.mdx — documented queue subcommands resolve through the real CLI dispatcher (#8511)',
      },
      {
        path: 'src/__tests__/mercato.test.ts',
        scans: 'docker/scripts and packages/create-app/template/docker/scripts — actual initialization output preserves credential redaction, exit status and marker behavior through both first-run flows (#7822)',
      },
      {
        path: 'src/lib/generators/__tests__/attachment-access.test.ts',
        scans: 'packages/core attachments generator plugin — installed-package and monorepo owner-policy discovery/bootstrap (#6726)',
      },
      {
        path: 'src/lib/generators/__tests__/module-subset.test.ts',
        scans: 'live Catalog and Entities dependency metadata across packages/core and all three module-generator variants — standalone dependency closure (#6517)',
      },
      {
        path: 'src/lib/generators/__tests__/module-facts.bc-guard.test.ts',
        scans: 'every package module source — generator BC resolve guard',
      },
      {
        path: 'src/lib/generators/__tests__/module-facts.customers.fixture.test.ts',
        scans: 'live packages/core/src/modules/customers sources — module-facts anti-drift fixture (#4534)',
      },
      {
        path: 'src/lib/generators/__tests__/module-facts.privacy.test.ts',
        scans: 'live customers and example module sources — module-facts privacy extraction',
      },
      {
        path: 'src/lib/generators/__tests__/module-facts.auth-source.test.ts',
        scans: 'live packages/core/src/modules sources — module-facts auth extraction (#4534)',
      },
      {
        path: 'src/lib/generators/__tests__/module-facts.extension-hosts.test.ts',
        scans: 'live packages/core/src/modules sources — generated custom-field declarations (#4534)',
      },
      {
        path: 'src/lib/generators/__tests__/module-extension-activations.test.ts',
        scans: 'live packages/core/src/modules/sales sources — shipped extension activation extraction and response-enricher host bindings (#7784)',
      },
      {
        path: 'src/lib/generators/__tests__/module-facts.local-reference.test.ts',
        scans: 'live packages/core/src/modules sources — module-facts local-reference resolution',
      },
      {
        path: 'src/lib/generators/__tests__/example-public-route-safety.test.ts',
        scans: 'apps/mercato and packages/create-app/template — example route safety (#3864)',
      },
      {
        path: 'src/lib/generators/__tests__/disabled-example-module.test.ts',
        scans: 'apps/mercato — generated registries with the example module disabled',
      },
      {
        path: 'src/lib/generators/__tests__/module-registry-requires-enforcement.test.ts',
        scans: 'live packages/ecommerce/src/modules/ecommerce/index.ts — the generated registry stays valid with the optional customer_accounts and customer_groups peers disabled (#9196)',
      },
      {
        path: 'src/lib/__tests__/release-notes-retired.test.ts',
        scans: 'repo-root docs — RELEASE_NOTES.md retirement (#4024)',
      },
      {
        path: 'src/lib/generators/__tests__/module-facts.example-fact-coverage.test.ts',
        scans: 'live apps/mercato/src/modules/example sources — the enum-derived factCoverage ledger, which fails both ways (a fact value with no row, and a row for a value the enum dropped), so a module change that adds an unledgered fact must fail its own PR (#4991)',
      },
      {
        path: 'src/lib/generators/__tests__/module-facts.local-reference.test.ts',
        scans: 'live apps/mercato/src/modules/example sources — local-reference fact discovery, projection and source fingerprints (#4991)',
      },
      {
        path: 'src/lib/scaffold/__tests__/scaffold-ds-contract.test.ts',
        scans: 'repo-root ESLint DS config and packages/eslint-plugin-ds — design-system compliance of generated CLI scaffold pages',
      },
    ],
  },
  {
    workspace: '@open-mercato/shared',
    workspaceDir: 'packages/shared',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/lib/db/__tests__/escapeLikePattern.test.ts',
        scans: 'packages/ and apps/ — unescaped LIKE patterns in query builders',
      },
      {
        path: 'src/lib/db/__tests__/pg-session-coverage.test.ts',
        scans: 'every packages/*/src runtime tree — raw pg Pool/Client connections that skip getPgSessionConfig() and so keep the server default TimeZone instead of OM_DB_DEFAULT_TIMEZONE. The connections it guards live in cli, events, search and other packages rather than in shared, so the turbo filter never selects this workspace for the PRs that add them.',
      },
      {
        path: 'src/modules/__tests__/cli-registry-boundary.test.ts',
        scans: 'packages/ and apps/ — runtime files reading the CLI-only module registry',
      },
      {
        path: 'src/lib/di/__tests__/di-injection-mode.test.ts',
        scans: 'every di.ts and container.ts under packages/ and apps/ — argument-taking asFunction registrations that skip .proxy(), which CLASSIC injection resolves by parameter name and a bundler may rename. The registrations it guards live in core, enterprise and app modules rather than in shared, so the turbo filter never selects this workspace for the PRs that can break them (#5861).',
      },
      {
        path: 'src/lib/di/__tests__/process-registrar-coverage.test.ts',
        scans: 'every module and app di.ts under packages/ and apps/ (plus apps/mercato/src/modules.ts and compat shims) — ensures every enabled module registrar calls defineProcessDiRegistrar so OM_PROCESS_CONTAINER_ROOT=on does not silently fall back to legacy containers (#14347).',
      },
      {
        path: 'src/lib/retention/__tests__/schedule-uuid-guard.test.ts',
        scans: 'every apps/* and packages/* source file — forbids new local stableScheduleUuid or stableUuidFromString declarations outside packages/shared/src/lib/retention/schedule.ts (#11210)',
      },
      {
        path: 'src/modules/__tests__/setup-integration-presets.test.ts',
        scans: 'every module setup.ts under packages/ and apps/ — environment preset providers must stay wired through applyIntegrationPresets rather than onTenantCreated or seedDefaults (#13871)',
      },
    ],
  },
  {
    workspace: '@open-mercato/cache',
    workspaceDir: 'packages/cache',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/__tests__/cache-di-contract-docs.test.ts',
        scans: 'packages/core/src/bootstrap.ts, packages/cache/AGENTS.md and .ai/review-checklist.md — cache DI token and CacheStrategy method names quoted by the docs',
      },
    ],
  },
  {
    workspace: '@open-mercato/content',
    workspaceDir: 'packages/content',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/__tests__/legal-entity.test.tsx',
        scans: 'repo-root legal documents — superseded operator identity',
      },
    ],
  },
  {
    workspace: '@open-mercato/search',
    workspaceDir: 'packages/search',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/__tests__/module-search-configs.test.ts',
        scans: 'every search.ts and migration snapshot under packages/*, apps/mercato and the create-app template — no secret or excluded field is returnable or indexed (#15228)',
      },
      {
        path: 'src/modules/search/__tests__/global-search-acl.test.ts',
        scans: 'every packages/core and packages/checkout module search.ts — searchable entities declare the view feature the global-search route filters on (#5163)',
      },
      {
        path: 'src/vector/provider/__tests__/standalone-and-bundle-boundary.test.ts',
        scans: 'the root Dockerfile — builder and dev-build stages copy both vector-store provider package manifests before `yarn install --immutable`',
      },
    ],
  },
  {
    workspace: '@open-mercato/guided-tours',
    workspaceDir: 'packages/guided-tours',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/modules/guided_tours/__tests__/anchor-coverage.test.ts',
        scans: 'every packages/*/src/modules and apps/mercato/src/modules — tour-anchors.ts / guided-tours.ts registries against module sources, backend routes, events and en locales (guided tours coverage gate)',
      },
    ],
  },
  {
    workspace: '@open-mercato/telemetry',
    workspaceDir: 'packages/telemetry',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/__tests__/default-unloaded.test.ts',
        scans: 'apps/mercato, packages/create-app/template, packages/cli and packages/queue runtime hosts — telemetry stays unloaded unless a backend is configured (#4475)',
      },
    ],
  },
  {
    workspace: '@open-mercato/ui',
    workspaceDir: 'packages/ui',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/primitives/__tests__/zindex-overlay.test.tsx',
        scans: 'apps/mercato and packages/create-app/template globals.css — z-index scale',
      },
      {
        path: 'src/primitives/__tests__/spacing-roles.test.ts',
        scans: 'apps/mercato and packages/create-app/template globals.css — spacing role tokens, compact density and the page grid; also packages/shared/src/lib/utils.ts, which must teach tailwind-merge the role names',
      },
      {
        path: 'src/backend/icons/__tests__/lucideRegistryGenerator.test.ts',
        scans: 'git-tracked files repo-wide — importers of the deep lucideRegistry.generated path',
      },
    ],
  },
  {
    workspace: '@open-mercato/storefront-ui',
    workspaceDir: 'packages/storefront-ui',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/__tests__/guards/tokens.test.ts',
        scans: 'apps/mercato globals.css — storefront tokens shared with the admin keep the admin values',
      },
      {
        path: 'src/__tests__/guards/size-budget.test.ts',
        scans: 'scripts/check-storefront-ui-budget.mjs — the 45 kB size budget and fixed dependency list',
      },
    ],
  },
  {
    workspace: '@open-mercato/cart',
    workspaceDir: 'packages/cart',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/modules/cart/__tests__/session-binding-callers.test.ts',
        scans: 'every packages/* and apps/* source file — `cartService.unlock`/`markConverted` calls and `cart.unlock`/`cart.markConverted` dispatches that omit `checkoutSessionId` (TC-CART-LOCK-03, #12389)',
      },
    ],
  },
  {
    workspace: '@open-mercato/ai-assistant',
    workspaceDir: 'packages/ai-assistant',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/modules/ai_assistant/lib/__tests__/generated-registry-loader.test.ts',
        scans: 'apps/mercato/src/modules/agent_examples/ai-tools.ts — verifies isolated per-module bundling and read-only tool registration against the real app-module fixture (#12973)',
      },
    ],
  },
  {
    workspace: '@open-mercato/enterprise',
    workspaceDir: 'packages/enterprise',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/modules/agent_orchestrator/__tests__/agent-taxonomy-rename.test.ts',
        scans: 'packages/core/src/modules/workflows plus the orchestrator module — retired `informative`/`actionable` wire values after the taxonomy rename',
      },
      {
        path: 'src/modules/agent_orchestrator/__tests__/agent-run-invocation-identity.test.ts',
        scans: 'packages/core/src/modules/workflows/lib — that the activity executor and the async worker both thread `invocationId` into the agent bridge, which is what gives an agent invocation an identity instead of a creation-time guess',
      },
      {
        path: 'src/modules/security/__tests__/enterprise-notification-category-labels.test.ts',
        scans: 'every packages/* and apps/* module i18n dictionary — translated notification category headings for enterprise notification types (#7095)',
      },
      {
        path: 'src/modules/encryption_keys/__tests__/package-isolation.test.ts',
        scans: 'stock OSS/Enterprise package manifests, create-app template manifest, and all five packages/{kms-driver,enterprise-kms-driver}-*/package.json — optional KMS driver isolation and static metadata contract (#9344)',
      },
      {
        path: 'src/modules/privacy/__tests__/decoupling-and-privacy.test.ts',
        scans: 'apps/mercato/src/modules.ts and packages/create-app/template/src/modules.ts — Enterprise privacy module flag gating and secrets denylist contract',
      },
      {
        path: 'src/modules/data_exit/__tests__/gdpr-return.test.ts',
        scans: 'packages/core/src/modules/audit_logs/migrations/.snapshot-open-mercato.json — recovery ledger tables keep empty GDPR return projection across physical snapshot columns',
      },
      {
        path: 'src/modules/privacy/__tests__/tenant-purge-inventory.test.ts',
        scans: 'packages/shared/src/lib/db/tableInventory.generated.ts — every database table in the shared inventory must be explicitly classified for whole-tenant purge (#11961)',
      },
    ],
  },
  {
    workspace: '@open-mercato/enterprise-rate-limit-kit',
    workspaceDir: 'packages/enterprise-rate-limit-kit',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/__tests__/packaging.unit.test.ts',
        scans: 'all six packages/enterprise-rate-limit-*/package.json, the stock rate-limit-provider-{memory,redis} manifests, and OSS/app/create-app template manifests — Enterprise rate-limit commercial packaging boundary and SDK isolation',
      },
    ],
  },
  {
    workspace: '@open-mercato/enterprise-rate-limit-vercel-firewall',
    workspaceDir: 'packages/enterprise-rate-limit-vercel-firewall',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/__tests__/packaging.unit.test.ts',
        scans: 'shared, core, CLI, Enterprise, app and template manifests — Vercel Firewall dependency isolation',
      },
    ],
  },
  {
    workspace: '@open-mercato/app',
    workspaceDir: 'apps/mercato',
    jestConfig: 'jest.config.cjs',
    tests: [
      {
        path: 'src/__tests__/module-override-acl-features.test.ts',
        scans: 'apps/mercato/src/modules plus every packages/ acl.ts — module override keys anchored to declared ACL features (#4462)',
      },
      {
        path: 'src/components/__tests__/starter-chrome-ds.test.ts',
        scans: 'apps/mercato and packages/create-app/template components — DS status tokens in starter chrome',
      },
      {
        path: 'src/components/__tests__/StartPageContent.test.tsx',
        scans: 'apps/mercato and packages/create-app/template StartPageContent — hydration-safety guard',
      },
      {
        path: 'src/__tests__/module-override-acl-features.test.ts',
        scans: 'apps/mercato/src/modules and every packages/ acl.ts — ACL override keys anchored to a declared feature (#4944)',
      },
      {
        path: 'src/__tests__/api-bootstrap-ui-boundary.test.ts',
        scans: 'every packages/*/src message-object contributor reached from the generated manifest — runtime imports of the @open-mercato/ui barrel on the API bootstrap path',
      },
      {
        path: 'src/modules/example/lib/__tests__/calendarEventTypeContract.test.ts',
        scans: 'packages/core customers calendar event type contract and packages/shared widget types — compiles the example module\'s local copy of the contract against the owner types',
      },
      {
        path: 'src/modules/example_customers_sync/lib/__tests__/customerInteractions.contract.test.ts',
        scans: 'packages/core customers customerInteractionReader — compiles the example_customers_sync local reader shape against the owner service',
      },
      {
        path: 'src/__tests__/product-configurator-opt-in.test.ts',
        scans: 'packages/create-app/template/src/modules.ts — product_configurator is registered only behind OM_ENABLE_PRODUCT_CONFIGURATOR',
      },
    ],
  },
]

/**
 * Tests that reach outside their own package but are deliberately NOT part of this run.
 * Each entry needs a reason, so the next person can tell "already covered" from "forgotten".
 */
export const CROSS_PACKAGE_EXCEPTIONS = [
  {
    path: 'packages/cli/src/lib/__tests__/documents-collaboration.test.ts',
    reason: 'Creates a fake Documents package under a per-test mkdtemp app root; its package paths are fixtures, not reads of repository Documents source. The CLI test suite owns this supervisor behavior.',
  },
  {
    path: 'apps/mercato/src/components/__tests__/DemoFeedbackWidget.test.tsx',
    reason: 'Reads onboarding locale dictionaries as fixture data for the app widget; it does not audit onboarding source. The app-owned Jest suite runs when this component changes, and onboarding owns dictionary validation.',
  },
  {
    path: 'packages/cli/src/lib/__tests__/module-search.test.ts',
    reason: 'Reads only package-local catalog fixtures and per-test mkdtemp app roots; packages/core and apps/mercato literals construct temporary resolver layouts, never audit repository sources.',
  },
  {
    path: 'packages/cli/src/lib/generators/__tests__/agent-files-extension.test.ts',
    reason: 'Reads nothing outside packages/cli — every `packages/...` literal is joined against a per-test mkdtemp fixture root, never the repo.',
  },
  {
    path: 'packages/create-app/src/lib/ci-flag.test.ts',
    reason: 'Reads nothing outside packages/create-app — process.cwd() is a per-test mkdtemp directory it scaffolds into, and its scripts/.github paths are inside that scaffold. Also already unfiltered via the create-app parity step (#3779).',
  },
  {
    path: 'packages/create-app/src/lib/application-csp.test.ts',
    reason: 'Already unfiltered — the "Check create-app template parity" CI step runs the whole create-mercato-app suite (#3779). It executes both app/template Next configs and proxies through node:test, so it does not belong in the Jest-based guard runner.',
  },
  {
    path: 'packages/create-app/src/lib/apply-starter-preset.test.ts',
    reason: 'Already unfiltered — the "Check create-app template parity" CI step runs the whole create-mercato-app suite (#3779).',
  },
  {
    path: 'packages/create-app/src/lib/root-layout-theme-script.test.ts',
    reason: 'Already unfiltered — covered by the same create-app parity step (#3779).',
  },
  {
    path: 'packages/create-app/src/lib/setup-ci-skill.test.ts',
    reason: 'Already unfiltered — the "Check create-app template parity" CI step runs the whole create-mercato-app suite (#3779). It compares the om-setup-ci skill\'s vendored templates/scripts/ci/{audit-ci,time-bomb-scanner}.mjs against the monorepo scripts/ originals.',
  },
  {
    path: 'packages/create-app/src/lib/template-dependency-drift.test.ts',
    reason: 'Already unfiltered — the "Check create-app template parity" CI step runs the whole create-mercato-app suite (#3779).',
  },
  {
    path: 'packages/create-app/src/lib/template-env-parity.test.ts',
    reason: 'Already unfiltered — the "Check create-app template parity" CI step runs the whole create-mercato-app suite (#3779). It compares apps/mercato/.env.example against packages/create-app/template/.env.example.',
  },
  {
    path: 'packages/create-app/src/lib/standalone-cache-strategy-guard.test.ts',
    reason: 'Already unfiltered — covered by the same create-app parity step (#3779).',
  },
  {
    path: 'packages/create-app/src/lib/template-example-module-parity.test.ts',
    reason: 'Already unfiltered — the "Check create-app template parity" CI step runs the whole create-mercato-app suite (#3779).',
  },
  {
    path: 'packages/create-app/src/lib/template-i18n-parity.test.ts',
    reason: 'Already unfiltered — the "Check create-app template parity" CI step runs the whole create-mercato-app suite (#3779).',
  },
  {
    path: 'packages/create-app/src/lib/template-modules-parity.test.ts',
    reason: 'Already unfiltered — the "Check create-app template parity" CI step runs the whole create-mercato-app suite (#3779). It reads apps/mercato/src/modules.ts and the template counterpart through the scripts/template-sync.ts transform, and it is a node:test file rather than a jest one, so it could not run under this jest-based runner anyway (#5598).',
  },
  {
    path: 'packages/create-app/src/lib/module-activation-fixtures.test.ts',
    reason: 'Already unfiltered — the "Check create-app template parity" CI step runs the whole create-mercato-app suite (#3779).',
  },
  {
    path: 'packages/create-app/src/lib/standalone-portal-email-env-guard.test.ts',
    reason: 'Already unfiltered — covered by the same create-app parity step (#3779).',
  },
  {
    path: 'packages/create-app/src/lib/agent-harness-evaluator.test.ts',
    reason: 'Already unfiltered — the same create-app parity step (#3779); its process.cwd() anchors sit inside fixture sources written into a sandbox, not repository reads.',
  },
  {
    path: 'packages/create-app/src/lib/agent-harness-release.test.ts',
    reason: 'Already unfiltered — the same create-app parity step (#3779); its process.cwd() anchor sits inside a fixture script string, not a repository read.',
  },
  {
    path: 'packages/create-app/src/lib/module-activation-fixtures.test.ts',
    reason: 'Already unfiltered — the same create-app parity step (#3779) runs the whole create-mercato-app suite. It also drives the real scaffolder and generator suite against a generated app, so it costs minutes rather than the seconds this runner budgets for the common PR path.',
  },
  {
    path: 'packages/create-app/src/lib/templates/templates.test.ts',
    reason: 'Already unfiltered: the "Check create-app template parity" CI step runs the whole create-mercato-app suite (#3779). `process.cwd()` only saves the directory `main` is run from; it reads nothing outside packages/create-app.',
  },
  {
    path: 'packages/ui/src/backend/__tests__/FieldDefinitionsEditor.test.tsx',
    reason: 'Package-local despite the repo-root anchor — it only reads packages/ui sources, so the turbo filter selects it correctly.',
  },
  {
    path: 'packages/ui/src/backend/__tests__/lazy-heavy-libraries.test.ts',
    reason: 'Package-local despite the repo-root anchor — it only reads packages/ui sources.',
  },
  {
    path: 'packages/ui/src/primitives/__tests__/no-deprecated-notice.test.ts',
    reason: 'Package-local despite the repo-root anchor — it only reads packages/ui sources.',
  },
  {
    path: 'packages/search-token-provider-postgres/src/__tests__/packed.smoke.test.ts',
    reason: 'Packed shared-only smoke test — packs search-token-provider-postgres, kms-driver-vault, and shared tarballs into a temp dir (too slow for the ~10s static REPO_WIDE_GUARDS lane); explicitly triggered by CROSS_WORKSPACE_PACKED_TESTS in scripts/ci/run-related-unit-tests.mts whenever any of those three workspaces changes.',
  },
  {
    path: 'packages/core/src/modules/entities/__tests__/cli-enc-key-003.integration.test.ts',
    reason: 'Live PostgreSQL / testcontainers integration test gated behind OM_PG_INTEGRATION=1; bundles the local CLI entry point from repoRoot rather than auditing other packages statically.',
  },
  {
    path: 'packages/enterprise/src/modules/maintenance/__tests__/store.test.ts',
    reason: 'Package-local unit test — `apps` is a synthetic temp-dir path and `process.cwd()` only asserts the argument passed to a mocked `createRequire`; it reads nothing outside packages/enterprise.',
  },
  {
    path: 'packages/shared/src/lib/crud/__tests__/enricher-presence-cross-process.integration.test.ts',
    reason: 'Package-local integration test — reads only its own `packages/shared/dist` build output and a per-test `mkdtemp` fixture directory; it does not audit or read other packages.',
  },
]

const CROSS_PACKAGE_ANCHOR = /findRepoRoot|process\.cwd\(\)/
const OUTSIDE_REFERENCE = /(['"`])(?:packages|apps|scripts|external)\/|(['"`])(?:packages|apps|scripts|external)\2|git ls-files/
const TEST_FILE = /\.test\.tsx?$/
const IGNORED_DIRECTORIES = new Set(['node_modules', 'dist', 'generated', '.turbo'])

/** `dirname(fileURLToPath(import.meta.url))` and friends are the ESM spelling of `__dirname`, not an ascent. */
const OWN_DIRECTORY_SPELLING = [
  /(?:path\.)?dirname\s*\(\s*fileURLToPath\s*\([^)]*\)\s*\)/g,
  /fileURLToPath\s*\(\s*new URL\s*\(\s*(['"`])\.?\/?\1\s*,[^)]*\)\s*\)/g,
]
const OWN_DIRECTORY_TOKEN = '__dirname'
const DIRECTORY_ANCHOR = /(?:^|[^\w$.])(?:__dirname|import\.meta\.dirname)(?![\w$])/
const BINDING = /(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::\s*[^=;\n]+?)?\s*=\s*([^;\n]+)/g
const PARENT_CALL = /(?:^|[^\w$])(?:path\.)?dirname\s*\(/g
const INLINE_ASCENT = /(?:path\.)?(?:resolve|join)\(\s*__dirname\s*,([^)]*)\)/g
const STRING_LITERAL = /'([^']*)'|"([^"]*)"|`([^`]*)`/g
const BINDING_RESOLUTION_PASSES = 3

/** Rewrites the ESM `__dirname` equivalents to the literal token, so they count as an anchor and not as an ascent. */
function normalizeOwnDirectory(source) {
  let normalized = source
  for (const spelling of OWN_DIRECTORY_SPELLING) {
    spelling.lastIndex = 0
    normalized = normalized.replace(spelling, OWN_DIRECTORY_TOKEN)
  }

  return normalized
}

/** How many directory levels the expression's string literals climb — `'..'`, `'../..'` and `'../../x'` all count. */
function countParentSegments(expression) {
  let total = 0
  STRING_LITERAL.lastIndex = 0
  let match = STRING_LITERAL.exec(expression)
  while (match) {
    const literal = match[1] ?? match[2] ?? match[3] ?? ''
    total += literal.split('/').filter((segment) => segment === '..').length
    match = STRING_LITERAL.exec(expression)
  }

  return total
}

/** Identifier lookups must ignore string contents, or a `'fixtures'` literal reads as the `fixtures` binding. */
function stripStringLiterals(expression) {
  STRING_LITERAL.lastIndex = 0
  return expression.replace(STRING_LITERAL, "''")
}

function countParentCalls(expression) {
  PARENT_CALL.lastIndex = 0
  let total = 0
  while (PARENT_CALL.exec(expression)) total += 1
  return total
}

function referencesIdentifier(expression, identifier) {
  return new RegExp(`(?:^|[^\\w$.])${identifier}(?![\\w$])`).test(expression)
}

/**
 * The ascent of a directory-valued expression, or `null` when it is not anchored on the test's own
 * directory. `Infinity` marks the repository's upward-walk shape — `dir = path.dirname(dir)` inside a
 * loop that stops when a probed path exists — whose depth is decided at runtime, so it must be assumed
 * to leave the workspace.
 */
function ascentOfExpression(expression, ascents, assignedName) {
  const code = stripStringLiterals(expression)
  let base = DIRECTORY_ANCHOR.test(code) ? 0 : null
  for (const [name, ascent] of ascents) {
    if (name === assignedName) continue
    if (referencesIdentifier(code, name)) base = Math.max(base ?? 0, ascent)
  }

  const climb = countParentCalls(code) + countParentSegments(expression)
  const walksUpwardFromItself =
    climb > 0 && ascents.has(assignedName) && referencesIdentifier(code, assignedName)
  if (walksUpwardFromItself) return Infinity
  if (base === null) return null

  return base + climb
}

/** Every directory-valued binding derived from the test's own directory, mapped to how far above it it points. */
function collectDirectoryAscents(source) {
  const ascents = new Map()

  for (let pass = 0; pass < BINDING_RESOLUTION_PASSES; pass += 1) {
    let changed = false
    BINDING.lastIndex = 0
    let match = BINDING.exec(source)
    while (match) {
      const [, name, expression] = match
      const ascent = ascentOfExpression(expression, ascents, name)
      if (ascent !== null && ascent > (ascents.get(name) ?? -1)) {
        ascents.set(name, ascent)
        changed = true
      }
      match = BINDING.exec(source)
    }

    if (!changed) break
  }

  return ascents
}

function collectTestFiles(directory, collected) {
  let entries
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true })
  } catch {
    return collected
  }

  for (const entry of entries) {
    if (IGNORED_DIRECTORIES.has(entry.name)) continue
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) collectTestFiles(full, collected)
    else if (TEST_FILE.test(entry.name)) collected.push(full)
  }

  return collected
}

/** Ascents written inline rather than bound to a name, e.g. `fs.readFileSync(path.resolve(__dirname, '..', '..'))`. */
function* inlineAscents(source) {
  INLINE_ASCENT.lastIndex = 0
  let match = INLINE_ASCENT.exec(source)
  while (match) {
    yield countParentSegments(match[1])
    match = INLINE_ASCENT.exec(source)
  }
}

/**
 * True when the test anchors on a path above its own workspace directory. `relativePath` is
 * `<root>/<workspace>/<dirs…>/<file>`, so the directory depth below the workspace root is the
 * segment count minus the two leading segments and the file name; an ascent larger than that
 * leaves the workspace.
 *
 * Ascents are counted both inline and through named bindings, because the repository writes the
 * locator both ways: `path.resolve(__dirname, '..', '..')` in one file, and a `let dir = __dirname`
 * walked upward with `dir = path.dirname(dir)` until a probed path exists in another (#4534).
 */
export function escapesPackageRoot(source, relativePath) {
  const normalized = normalizeOwnDirectory(source)
  if (CROSS_PACKAGE_ANCHOR.test(normalized)) return true

  const depthBelowPackageRoot = relativePath.split('/').length - 3
  for (const ascent of collectDirectoryAscents(normalized).values()) {
    if (ascent > depthBelowPackageRoot) return true
  }

  for (const ascent of inlineAscents(normalized)) {
    if (ascent > depthBelowPackageRoot) return true
  }

  return false
}

/**
 * Heuristic discovery of tests that audit files outside their own workspace: they anchor on a
 * repo root (a `__dirname` ascent past the workspace root, a `findRepoRoot()` helper, or
 * `process.cwd()`) AND reference another tree (`packages/`, `apps/`, `scripts/`, `external/`,
 * or `git ls-files`). Scans the `src` tree of every workspace under `packages` and `apps`; the optional
 * `external/official-modules` submodule is out of scope because it is absent in CI. Returns
 * repo-relative paths, so the manifest test can compare them against the enumeration above.
 */
export function findCrossPackageTestCandidates(repoRoot = REPO_ROOT) {
  const candidates = []

  for (const workspaceRoot of ['packages', 'apps']) {
    let workspaces
    try {
      workspaces = fs.readdirSync(path.join(repoRoot, workspaceRoot), { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of workspaces) {
      if (!entry.isDirectory()) continue
      const sourceRoot = path.join(repoRoot, workspaceRoot, entry.name, 'src')
      for (const file of collectTestFiles(sourceRoot, [])) {
        const relativePath = path.relative(repoRoot, file).split(path.sep).join('/')
        const source = fs.readFileSync(file, 'utf8')
        if (!OUTSIDE_REFERENCE.test(source)) continue
        if (!escapesPackageRoot(source, relativePath)) continue
        candidates.push(relativePath)
      }
    }
  }

  return candidates.sort((left, right) => left.localeCompare(right))
}

/** Every guard path from the manifest, repo-relative. */
export function listGuardPaths() {
  return REPO_WIDE_GUARDS.flatMap((group) => group.tests.map((test) => `${group.workspaceDir}/${test.path}`))
}

/**
 * Jest arguments for one workspace group. `--passWithNoTests=false` is load-bearing: every
 * workspace jest config sets `passWithNoTests: true`, so a guard that stops matching its
 * config's `testMatch` (moved out of `__tests__/`, renamed to `.spec.ts`) would otherwise exit 0
 * having run nothing — the silent zero-match this runner exists to prevent.
 */
export function buildJestArgs(group) {
  return [
    '--config',
    group.jestConfig,
    '--passWithNoTests=false',
    '--runTestsByPath',
    ...group.tests.map((test) => test.path),
  ]
}

function runGuardGroup(group) {
  const workspaceDir = path.join(REPO_ROOT, group.workspaceDir)
  const jestBinary = resolveProjectBinary('jest', { cwd: REPO_ROOT })
  const resolvedSpawn = resolveSpawnCommand(jestBinary, buildJestArgs(group))

  console.log(`\n▶ ${group.workspace} — ${group.tests.length} repo-wide guard(s)`)
  const result = spawn.sync(resolvedSpawn.command, resolvedSpawn.args, {
    cwd: workspaceDir,
    stdio: 'inherit',
    ...resolvedSpawn.spawnOptions,
  })

  if (result.error) {
    console.error(`Failed to run jest for ${group.workspace}: ${result.error.message}`)
    return false
  }

  return result.status === 0
}

function printManifest() {
  for (const group of REPO_WIDE_GUARDS) {
    console.log(`${group.workspace} (${group.workspaceDir})`)
    for (const test of group.tests) {
      console.log(`  - ${test.path} — ${test.scans}`)
    }
  }
  console.log('\nDeliberately excluded:')
  for (const exception of CROSS_PACKAGE_EXCEPTIONS) {
    console.log(`  - ${exception.path} — ${exception.reason}`)
  }
}

function main() {
  if (process.argv.slice(2).includes('--list')) {
    printManifest()
    return
  }

  const failedWorkspaces = []
  for (const group of REPO_WIDE_GUARDS) {
    if (!runGuardGroup(group)) failedWorkspaces.push(group.workspace)
  }

  if (failedWorkspaces.length > 0) {
    console.error(`\nRepo-wide guards failed in: ${failedWorkspaces.join(', ')}`)
    process.exit(1)
  }

  console.log(`\nAll repo-wide guards passed (${listGuardPaths().length} test files).`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
