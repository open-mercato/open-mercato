import { defineConfig } from '@playwright/test';
import path from 'node:path';
import { discoverIntegrationSpecFiles } from '../../../packages/cli/src/lib/testing/integration-discovery';

const captureScreenshots = process.env.PW_CAPTURE_SCREENSHOTS === '1';
const isGitHubActions = process.env.GITHUB_ACTIONS === 'true';
const projectRoot = path.resolve(__dirname, '..', '..', '..');
const qaTestResultsRoot = path.join(projectRoot, '.ai', 'qa', 'test-results');
const normalizePath = (value: string) => value.split(path.sep).join('/');
const STATIC_TEST_IGNORES = [
  `${normalizePath(path.join(projectRoot, 'apps', 'mercato', '.mercato'))}/**`,
  `${normalizePath(path.join(projectRoot, '.claude'))}/**`,
  `${normalizePath(path.join(projectRoot, '.codex'))}/**`,
  // Exclude stale worktrees used by auto-create-pr / auto-continue-pr /
  // auto-review-pr. Their source trees live under `.ai/tmp/` with their
  // own `__integration__/` folders; the Playwright discovery would
  // otherwise pick those up and run them against the current dev server,
  // which produces thousands of false failures.
  `${normalizePath(path.join(projectRoot, '.ai', 'tmp'))}/**`,
  // Same hazard, different tool: `.ai/cezar/worktrees/<id>/` holds full source
  // trees with their own `__integration__/` folders and their own
  // `node_modules`. A discovered spec path is a testDir-relative glob, so it
  // matches the copy inside a worktree too — which both duplicates every spec
  // and loads a SECOND @playwright/test from that tree, aborting the run.
  `${normalizePath(path.join(projectRoot, '.ai', 'cezar'))}/**`,
  // The create-app template ships specs that mirror apps/mercato/example.
  // They are designed to run against a freshly scaffolded standalone app
  // via `yarn test:create-app:integration`. Running them here against the
  // monorepo's apps/mercato dev server duplicates the apps/mercato suite
  // and produces cascading timeouts because the dev server is already
  // serving the apps/mercato copies.
  `${normalizePath(path.join(projectRoot, 'packages', 'create-app', 'template'))}/**`,
];
// `.ai/qa/tests` is retained for the shared Playwright config only.
// Executable specs must live in module-local `__integration__` folders.
const disabledLegacyIntegrationRoot = path.join(projectRoot, '.ai', 'qa', 'tests', '__legacy_disabled__');
const discoveredSpecs = discoverIntegrationSpecFiles(projectRoot, disabledLegacyIntegrationRoot);

// Affected-only: when OM_INTEGRATION_MODULES is set, restrict to those modules.
// A spec is included if its moduleName is in the set, or any of its requiredModules is.
// Specs with moduleName === null are always included.
const affectedModules = process.env.OM_INTEGRATION_MODULES
    ? new Set(
          process.env.OM_INTEGRATION_MODULES.split(',')
              .map((m) => m.trim().toLowerCase())
              .filter(Boolean),
      )
    : null;

const filteredSpecs =
    affectedModules && affectedModules.size > 0
        ? discoveredSpecs.filter((spec) => {
              if (spec.moduleName === null) return true;
              if (affectedModules.has(spec.moduleName.toLowerCase())) return true;
              if (spec.requiredModules.some((m) => affectedModules.has(m.toLowerCase()))) return true;
              return false;
          })
        : discoveredSpecs;

const filteredSpecPaths = filteredSpecs.map((entry) => entry.path);
<<<<<<< HEAD
=======
const NO_TESTS_MATCH = ['.ai/qa/tests/__no_tests__/*.spec.ts'];
const DEFAULT_TEST_TIMEOUT_MS = 20_000;

// Test budgets are owned here, never by `test.setTimeout` / `describe.configure` in a spec.
// List a spec (projectRoot-relative path) only when a single test legitimately drives several
// browser sessions or scoped tenant fixtures end to end, or bootstraps the whole app inside
// the Playwright worker, and cannot fit the default budget.
const EXTENDED_TEST_TIMEOUTS_MS: Record<string, number> = {
  'packages/ai-assistant/src/modules/ai_assistant/__integration__/TC-AI-ACTIONS-SCOPE-012-transformed-attachments.spec.ts': 120_000,
  'packages/core/src/modules/auth/__integration__/TC-AUTH-046-consent-events-and-panel.spec.ts': 90_000,
  'packages/core/src/modules/auth/__integration__/TC-AUTH-047-consent-erasure-cli.spec.ts': 90_000,
  'packages/core/src/modules/auth/__integration__/TC-AUTH-048-user-delete-undo-consent-untouched.spec.ts': 90_000,
  'packages/core/src/modules/auth/__integration__/TC-AUTH-049-consent-idempotency.spec.ts': 90_000,
  'packages/core/src/modules/auth/__integration__/TC-AUTH-12644-erasure-consent-log.spec.ts': 90_000,
  'packages/core/src/modules/auth/__integration__/TC-AUTH-11489-serving-schedule.spec.ts': 180_000,
  'packages/core/src/modules/auth/__integration__/TC-AUTH-13968-bcrypt-concurrency.spec.ts': 120_000,
  'packages/content/src/modules/content/__integration__/TC-CONTENT-006-legal-import-cli.spec.ts': 60_000,
  'packages/core/src/modules/customer_accounts/__integration__/TC-AI-INJECT-010-portal-inject.spec.ts': 120_000,
  'packages/core/src/modules/catalog/__integration__/TC-CAT-OMNI-007-variant-persistence-ui.spec.ts': 60_000,
  'packages/core/src/modules/catalog/__integration__/TC-CAT-11670-pricing-view-permission.spec.ts': 180_000,
  'packages/core/src/modules/catalog/__integration__/TC-CAT-11670-pricing-read-paths.spec.ts': 120_000,
  'packages/core/src/modules/currencies/__integration__/TC-CUR-021-code-change-rate-guard.spec.ts': 60_000,
  'packages/core/src/modules/customers/__integration__/TC-CRM-12644-exists-tasks.spec.ts': 90_000,
  'packages/core/src/modules/customers/__integration__/TC-CRM-8989-root-workload.spec.ts': 60_000,
  'packages/core/src/modules/customers/__integration__/TC-CRM-EMAIL-SUM-001.spec.ts': 60_000,
  'packages/core/src/modules/customers/__integration__/TC-CRM-EMAIL-SUM-002.spec.ts': 60_000,
  'packages/core/src/modules/customers/__integration__/TC-CRM-EMAIL-SUM-003.spec.ts': 60_000,
  'packages/core/src/modules/customers/__integration__/TC-CRM-EMAIL-SUM-004.spec.ts': 60_000,
  'packages/core/src/modules/customers/__integration__/TC-CRM-EMAIL-SUM-005.spec.ts': 60_000,
  'packages/core/src/modules/customers/__integration__/TC-CRM-EMAIL-SUM-006.spec.ts': 90_000,
  'packages/core/src/modules/customers/__integration__/TC-CRM-EMAIL-SUM-007.spec.ts': 60_000,
  'packages/core/src/modules/dashboards/__integration__/TC-DASH-013-seed-defaults-tenant-role.spec.ts': 120_000,
  'packages/core/src/modules/entities/__integration__/TC-ENTITIES-9106-relation-options-security.spec.ts': 60_000,
  'packages/core/src/modules/entities/__integration__/TC-KMS-READY-001.spec.ts': 120_000,
  'packages/core/src/modules/sales/__integration__/TC-SALES-055-recurrence-scope.spec.ts': 60_000,
  'packages/core/src/modules/sales/__integration__/TC-SALES-056-convert-canceled-quote.spec.ts': 60_000,
  'packages/core/src/modules/sales/__integration__/TC-SALES-10567-order-undo-audit.spec.ts': 60_000,
  'packages/core/src/modules/sales/__integration__/TC-SALES-10676-converted-order-search.spec.ts': 60_000,
  'packages/core/src/modules/warranty_claims/__integration__/TC-WC-9743-portal-record-lock-boundary.spec.ts': 180_000,
  'packages/core/src/modules/wms/__integration__/TC-WMS-004-sales-order-warehouse-assignment.spec.ts': 120_000,
  'packages/documents/src/modules/documents/__integration__/TC-DOCUMENTS-031.spec.ts': 120_000,
  'packages/documents/src/modules/documents/__integration__/TC-DOCUMENTS-032.spec.ts': 120_000,
  'packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-14897-judge-money.spec.ts': 60_000,
  'packages/enterprise/src/modules/record_locks/__integration__/TC-LOCK-RECIPIENT-BUDGET.spec.ts': 60_000,
  'packages/enterprise/src/modules/record_locks/__integration__/TC-LOCK-ROW-PROVIDER-revocation.spec.ts': 180_000,
  'packages/onboarding/src/modules/onboarding/__integration__/TC-ONB-008-integration-preset-tenant-scope.spec.ts': 300_000,
  'packages/onboarding/src/modules/onboarding/__integration__/TC-ONB-011-marketing-consent-ownership.spec.ts': 240_000,
};

const specPathsByTimeout = new Map<number, string[]>();
for (const specPath of filteredSpecPaths) {
  const timeout = EXTENDED_TEST_TIMEOUTS_MS[specPath] ?? DEFAULT_TEST_TIMEOUT_MS;
  specPathsByTimeout.set(timeout, [...(specPathsByTimeout.get(timeout) ?? []), specPath]);
}
const defaultSpecPaths = specPathsByTimeout.get(DEFAULT_TEST_TIMEOUT_MS) ?? [];
const extendedTimeoutProjects = [...specPathsByTimeout.entries()]
  .filter(([timeout]) => timeout !== DEFAULT_TEST_TIMEOUT_MS)
  .map(([timeout, specPaths]) => ({
    name: `extended-timeout-${timeout / 1000}s`,
    testMatch: specPaths,
    timeout,
  }));
>>>>>>> 667c8f8e8c (fix(onboarding): clear pre-seeded marketing consent when subsequent signup disagrees (#15018))

export default defineConfig({
  testDir: projectRoot,
  respectGitIgnore: true,
  testMatch: filteredSpecPaths.length > 0 ? filteredSpecPaths : ['.ai/qa/tests/__no_tests__/*.spec.ts'],
  testIgnore: [
    ...STATIC_TEST_IGNORES,
  ],
  timeout: 20_000,
  expect: {
    timeout: 20_000,
  },
  retries: 1,
  workers: 1,
  use: {
    baseURL: process.env.BASE_URL || 'http://localhost:3000',
    headless: true,
    screenshot: captureScreenshots ? 'on' : 'only-on-failure',
    trace: 'on-first-retry',
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] }
      : undefined,
  },
  reporter: isGitHubActions
    ? [
        ['github'],
        ['list'],
        ['json', { outputFile: path.join(qaTestResultsRoot, 'results.json') }],
        ['html', { outputFolder: path.join(qaTestResultsRoot, 'html'), open: 'never' }],
      ]
    : [
        ['list'],
        ['json', { outputFile: path.join(qaTestResultsRoot, 'results.json') }],
        ['html', { outputFolder: path.join(qaTestResultsRoot, 'html'), open: 'never' }],
      ],
  outputDir: path.join(qaTestResultsRoot, 'artifacts'),
});
