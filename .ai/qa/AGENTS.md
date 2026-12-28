# QA Integration Testing Instructions

## Always

- Prefer executable Playwright TypeScript tests in module `__integration__` folders.
- Reuse shared helpers from `@open-mercato/core/helpers/integration/*`.
- Keep integration tests independent, data-independent, deterministic, and safe across retries.
- Create required fixtures per test and clean up created data in `finally`/teardown.
- Check `.ai/qa/ephemeral-env.json` before starting a new manual exploration environment.

## Ask First

- Ask before applying migrations or resetting a developer's local database.
- Ask before adding tests that require live external services or secrets instead of using metadata gates.
- Ask before placing executable specs outside the preferred module `__integration__` locations.

## Never

- Never put executable `.spec.ts` files under `.ai/qa/tests` (except the `__no_tests__/` sentinel `playwright.config.ts` matches when no specs are selected); that directory is for shared Playwright config.
- Never rely on seeded/demo data being present.
- Never leave broken tests; fix them or use `test.skip()` with a clear reason.
- Never use loose `testIgnore` globs that can match parent workspace paths.

## Validation Commands

```bash
yarn test:integration
yarn test:integration:ephemeral
npx playwright test --config .ai/qa/tests/playwright.config.ts --list
```

## Quick Start

```bash
# Run all integration tests headlessly (zero token cost, CI-ready)
yarn test:integration

# Run tests matching a module/category path fragment
npx playwright test --config .ai/qa/tests/playwright.config.ts sales

# Run all tests in ephemeral containers (no dev server needed, Docker required)
yarn test:integration:ephemeral

# Run tests from an interactive menu in persisted ephemeral environment
yarn test:integration:ephemeral:interactive

# Start isolated ephemeral app only (for MCP/manual exploration)
yarn test:integration:ephemeral:start

# View HTML report
yarn test:integration:report
```

Preferred local workflow for short iterations:
1. Start `yarn test:integration:ephemeral:start`
2. Reuse the running environment from `.ai/qa/ephemeral-env.json`
3. Use `/om-integration-tests` against that URL

Discovery troubleshooting:
- If Playwright reports `No tests found`, run `npx playwright test --config .ai/qa/tests/playwright.config.ts --list` first.
- Keep `testIgnore` entries in `.ai/qa/tests/playwright.config.ts` scoped to absolute paths under `projectRoot`; avoid loose relative globs such as `.codex/**` that can match parent workspace paths.

---

## Directory Structure

```
.ai/qa/
├── AGENTS.md                    # This file
├── scenarios/                   # OPTIONAL — markdown test case descriptions
│   ├── TC-AUTH-001-*.md         #   Human-readable, used as input for test generation
│   ├── TC-CAT-001-*.md         #   NOT required — tests can be generated directly
│   └── ...
├── tests/                       # Playwright config only — do not place specs here
│   ├── playwright.config.ts
└── ...

packages/<package>/src/modules/<module>/__integration__/   # Preferred test location
apps/mercato/src/modules/<module>/__integration__/         # App-specific modules
packages/enterprise/modules/<module>/__integration__/      # Optional enterprise overlay tests
```

---

## Reusable Helpers

Use shared helpers from `@open-mercato/core/helpers/integration/*`. These are published in the npm package and available to both monorepo and standalone app developers.

> **Legacy path**: `@open-mercato/core/modules/core/__integration__/helpers/*` still works in the monorepo via re-exports but is NOT available from npm. New code should use the `@open-mercato/core/helpers/integration/*` path.

| Helper Import | Main Exports | Typical Use |
|------|-------|--------|
| `@open-mercato/core/helpers/integration/auth` | `login`, `DEFAULT_CREDENTIALS` | UI authentication and role-based login (`admin`, `employee`, `superadmin`) |
| `@open-mercato/core/helpers/integration/api` | `getAuthToken`, `apiRequest` | Authenticated API setup and raw API calls in integration tests |
| `@open-mercato/core/helpers/integration/authUi` | `createUserViaUi` | Auth module UI flows for user creation/edit smoke coverage |
| `@open-mercato/core/helpers/integration/catalogFixtures` | `createProductFixture`, `deleteCatalogProductIfExists` | Catalog fixture lifecycle for setup/cleanup |
| `@open-mercato/core/helpers/integration/crmFixtures` | `createCompanyFixture`, `createPersonFixture`, `createDealFixture`, `deleteEntityIfExists`, `readJsonSafe` | Customers/CRM fixture creation and cleanup; `readJsonSafe` for parsing Playwright APIResponse body to JSON |
| `@open-mercato/core/helpers/integration/salesFixtures` | `createSalesQuoteFixture`, `createSalesOrderFixture`, `createOrderLineFixture`, `deleteSalesEntityIfExists` | Sales API fixture lifecycle |
| `@open-mercato/core/helpers/integration/salesUi` | `createSalesDocument`, `addCustomLine`, `updateLineQuantity`, `deleteLine`, `addAdjustment`, `addPayment`, `addShipment`, `readGrandTotalGross` | Sales document UI interactions and totals assertions |
| `@open-mercato/core/helpers/integration/queue` | `drainIntegrationQueue` | Drains local queue jobs in the correct app context; standalone runs spawn from `OM_TEST_APP_ROOT` so worker env/package resolution matches the app under test |
| `@open-mercato/core/helpers/integration/authFixtures` | `createRoleFixture`, `deleteRoleIfExists`, `createUserFixture`, `deleteUserIfExists`, `createOrganizationFixture`, `deleteOrganizationIfExists`, `setRoleAclFeatures`, `setUserAclVisibility`, `apiRequestWithSelectedOrg` | Role, user, organization, and ACL fixture lifecycle |
| `@open-mercato/core/helpers/integration/scopedActorFixtures` | `createMinimalRoleUser`, `createMultiOrgAdmin` | Non-superadmin actors with explicit Role ACL features and multi-org selected-vs-home organization scoping (reference: `TC-CRM-SCOPED-ACTOR-001`) |
| `@open-mercato/core/helpers/integration/generalFixtures` | `readJsonSafe`, `getTokenContext`, `expectId`, `deleteEntityByPathIfExists` | General-purpose test utilities |
| `@open-mercato/core/helpers/integration/dictionariesFixtures` | `createDictionaryFixture` | Dictionary fixture creation |
| `@open-mercato/core/helpers/integration/requestBudget` | `measureRequest`, `expectWithinBudget` | Request budgets (#8993): per-request statements, encryption-policy reads, containers and schema probes from the integration-mode `x-om-request-cost` headers. Reference: `TC-CUSTOMERS-BUDGET-001`. Lower a budget in the PR that makes a route cheaper; raise one only on purpose |
| `@open-mercato/core/modules/integrations/lib/oauth/testing/fakeAuthorizationServer` | `startFakeAuthorizationServer` | In-process fake OAuth2 authorization server (rotation modes, injected failures, revocation, counters) for Jest suites of OAuth grant code; no `@playwright/test` import |
| `@open-mercato/core/helpers/integration/oauthGrantTestRoute` | `isOAuthGrantTestRouteAvailable`, `connectTestGrant`, `refreshTestGrant`, `corruptTestGrant`, `resetTestGrants` | Drives the `test_oauth_grant` grant through the test-only route (`OM_ENABLE_TEST_OAUTH_GRANTS`); skip the spec when unavailable, `resetTestGrants` in setup and teardown |
| `@open-mercato/core/helpers/integration/appInstance` | `startIsolatedAppInstance`, `isolatedAppInstanceUnavailableReason` | Starts a dedicated Next server from the same build/DB with custom env (`beforeAll` / `afterAll`) for features gated by instance env vars |

Import pattern from module tests:

```ts
import { login } from '@open-mercato/core/helpers/integration/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
```

Queue-backed tests:
- If a test creates a local queue job and then waits for a result, call `drainIntegrationQueue('<queue-name>')` instead of importing worker handlers or `createRequestContainer` directly in the spec.
- This is required for standalone parity (`OM_TEST_APP_ROOT`) because the Playwright process is the monorepo, while the job was created by the scaffolded app. The helper runs the drain from the target app root so env, generated files, package versions, and encryption keys match.

Instance-env-gated feature tests:
- Tests for features enabled by an instance-level environment variable MUST use `startIsolatedAppInstance` (with `isolatedAppInstanceUnavailableReason()` for non-ephemeral skips) rather than env-dependent `test.skip`, and MUST NOT change the shared CI instance's environment.

> **Barrel import** (subset): `@open-mercato/core/testing/integration` re-exports the most common helpers as a single import for convenience.

### Multi-organization tests

> **Multi-organization tests.** A test of behavior that depends on the selected organization MUST include a case where a non-superadmin actor (`createMultiOrgAdmin`) acts with a selected organization other than its home organization. Keep the superadmin case where the code under test has superadmin-specific behavior (an `isSuperAdmin` branch, cross-tenant selection, "All organizations"). Do not replace existing superadmin cases. Permission-boundary tests use `createMinimalRoleUser` with an explicit feature list, never the seeded `admin`/`employee` roles. Never modify the seeded roles from a test.

---

## CrudForm Field-Persistence Sweep (#2466)

Automated follow-up to the manual CrudForm data-persistence QA (umbrella #2466). Every
CrudForm / detail-edit surface gets a spec proving it **saves and reloads every field type**
— scalars, dictionary references, multiselect/array values, and **custom fields** — on both
create and update. Specs land per-module under `__integration__/TC-<MOD>-CRUDFORM-*.spec.ts`.

### Shared harness

`@open-mercato/core/helpers/integration/crudFormPersistence`:

- `skipIfCrudFormExtensionTestsDisabled()` — call in `test.beforeAll`; skips the spec when the
  sweep is disabled (see flag below).
- `runCrudFormRoundTrip(config)` — runs create → read-back → assert all fields → update →
  read-back → assert → delete for a makeCrud collection route. Pass `expectAfterCreate` /
  `expectAfterUpdate` as `{ scalars?, customFields? }`. Supply `readById` for detail-GET routes.
- `assertScalarFieldsPersisted(record, expected)` / `assertCustomFieldsPersisted(record, expected)`
  — for hand-written specs that don't fit the round-trip runner.
- `getCustomFieldValue(record, name)` — resolves a custom field from any response shape
  (`customValues` bare keys, top-level `cf_<name>` / `cf:<name>`, or a `customFields[]` array).

Reference spec: `packages/core/src/modules/currencies/__integration__/TC-CUR-CRUDFORM-001.spec.ts`.

### Disable flag

`OM_INTEGRATION_CRUDFORM_EXTENSION_TESTS_DISABLED` (default **false** → the sweep runs). Set
truthy (`1`/`true`/`yes`/`on`) to skip every CrudForm-persistence spec wholesale without
deleting them — parsed via `parseBooleanWithDefault` from `@open-mercato/shared/lib/boolean`.

### Re-run the whole sweep

```bash
# All CrudForm-persistence specs across all modules (against a running app on :3000):
npx playwright test --config .ai/qa/tests/playwright.config.ts CRUDFORM
# One module only:
OM_INTEGRATION_MODULES=currencies npx playwright test --config .ai/qa/tests/playwright.config.ts CRUDFORM
# Disable the sweep (e.g. on a constrained CI lane):
OM_INTEGRATION_CRUDFORM_EXTENSION_TESTS_DISABLED=1 yarn test:integration
```

The pure harness logic (env-gate + custom-field resolution) is unit-tested under jest at
`packages/core/src/helpers/integration/__tests__/crudFormFields.test.ts` (runs in `yarn test`).

---

## Scenarios Are Optional

Markdown test scenarios (`.ai/qa/scenarios/TC-*.md`) are **optional reference material**. Tests can be generated through any of these paths:

| Path | Input | Output |
|------|-------|--------|
| **From spec** | `.ai/specs/*.md` or `.ai/specs/enterprise/*.md` | `.spec.ts` directly (no scenario needed) |
| **From scenario** | `.ai/qa/scenarios/TC-*.md` | `.spec.ts` mapped from scenario steps |
| **From description** | Verbal/written feature description | `.spec.ts` directly |
| **From skill** | `/om-integration-tests` | `.spec.ts` + optional scenario markdown |

---

## Two Testing Modes

### 1. Executable Tests (Playwright TypeScript) — Preferred

Pre-written tests discovered from module `__integration__` folders run headlessly via `yarn test:integration`. Zero token cost, CI-ready. Do not add executable `.spec.ts` files under `.ai/qa/tests`; that directory is reserved for the shared Playwright config.

```bash
yarn test:integration
```

### 2. Manual AI-Driven Tests (Playwright MCP)

An AI agent reads a scenario or spec and executes it interactively via Playwright MCP. Useful for exploratory testing and for creating new executable tests.

---

## Interactive Ephemeral Runner

Use interactive mode as the default local workflow when you want one ephemeral app/database session and multiple test runs without repeating full bootstrap.

```bash
yarn test:integration:ephemeral:interactive
```

What you can do from the menu:

- Run all tests
- Run one selected `.spec.ts` file
- Refresh the discovered test list
- Open Playwright HTML report
- Quit and clean up the environment

Useful flags:

- `--workers <n>`
- `--retries <n>`
- `--verbose`
- `--screenshots`
- `--no-screenshots`

Environment state:

- Active ephemeral environment is written to `.ai/qa/ephemeral-env.json`
- Default app port is `5001` when available
- If `5001` is busy, a free fallback port is used and written to `.ai/qa/ephemeral-env.json`
- File is cleared automatically when the ephemeral environment is stopped

---

## How to Create New Tests

### Option A: Use `/om-integration-tests` Skill (Recommended)

The skill reads the related spec, explores the running app via Playwright MCP, and produces executable tests automatically. It optionally generates a markdown scenario for documentation.

```
/om-integration-tests
```

### Option B: Manual Workflow

#### Step 1 — Understand What to Test

Read one of:
- A spec from `.ai/specs/*.md` or `.ai/specs/enterprise/*.md`
- A scenario from `.ai/qa/scenarios/TC-*.md` (if one exists)
- A feature description from the user

#### Step 2 — Explore via Playwright MCP

Always check `.ai/qa/ephemeral-env.json` first and reuse an existing running environment.

If no active environment exists, start interactive mode first:

```bash
yarn test:integration:ephemeral:start
```

Use isolated app mode only for MCP/manual exploration without the menu:

```bash
yarn test:integration:ephemeral:start
```

Use `base_url` from `.ai/qa/ephemeral-env.json` to avoid interference with any other local app instance.

Walk through the test flow interactively to discover actual selectors:

```
mcp__playwright__browser_navigate({ url: "http://127.0.0.1:<ephemeral-port>/login" })
mcp__playwright__browser_snapshot()
mcp__playwright__browser_click({ element: "Submit button", ref: "..." })
```

For each test step:
1. Execute the action via Playwright MCP
2. Snapshot to identify actual element locators (roles, labels, text)
3. Verify the expected result matches reality
4. Note the locator strategy that works

#### Step 3 — Write the TypeScript Test

Create the test in the module where behavior lives:

- `packages/<package>/src/modules/<module>/__integration__/TC-{CATEGORY}-{XXX}.spec.ts`
- `apps/mercato/src/modules/<module>/__integration__/TC-{CATEGORY}-{XXX}.spec.ts`
- `packages/create-app/template/src/modules/<module>/__integration__/TC-{CATEGORY}-{XXX}.spec.ts`
- `packages/enterprise/modules/<module>/__integration__/TC-{CATEGORY}-{XXX}.spec.ts` for overlay tests only
- Nested subfolders inside `__integration__` are supported

**UI test template:**

```typescript
import { test, expect } from '@playwright/test';
import { login } from './helpers/auth';

/**
 * TC-{CATEGORY}-{XXX}: {Title}
 * Source: .ai/qa/scenarios/TC-{CATEGORY}-{XXX}-{slug}.md (if exists)
 */
test.describe('TC-{CATEGORY}-{XXX}: {Title}', () => {
  test.beforeEach(async ({ page }) => {
    await login(page, 'admin');
  });

  test('should {main scenario}', async ({ page }) => {
    await page.goto('/backend/...');
    await page.getByRole('button', { name: '...' }).click();
    await expect(page.getByText('...')).toBeVisible();
  });
});
```

**API test template:**

```typescript
import { test, expect } from '@playwright/test';
import { getAuthToken, apiRequest } from './helpers/api';

/**
 * TC-{CATEGORY}-{XXX}: {Title}
 * Source: .ai/qa/scenarios/TC-{CATEGORY}-{XXX}-{slug}.md (if exists)
 */
test.describe('TC-{CATEGORY}-{XXX}: {Title}', () => {
  let token: string;

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request);
  });

  test('should {main scenario}', async ({ request }) => {
    const response = await apiRequest(request, 'GET', '/api/...', { token });
    expect(response.ok()).toBeTruthy();
    const body = await response.json();
    expect(body).toHaveProperty('...');
  });
});
```

#### Step 4 — Verify

Run the test to confirm it passes:

```bash
npx playwright test --config .ai/qa/tests/playwright.config.ts <path-to-test-file>
```

### Standalone preset boot

Run `yarn test:create-app:integration --preset crm` (or `empty` or `wms`) from the monorepo with Docker and Playwright Chromium available. The runner publishes compiled packages to an isolated local Verdaccio, scaffolds the selected preset, initializes a disposable database and starts the production build. The backend navigation crawl and preset golden paths run by default. Add `--full` to also run the module suites eligible for that preset.

Preset-only specs declare `requiredEnvVars: ['OM_PRESET_BOOT']`. The runner sets the preset ID and points discovery at the installed app with `OM_TEST_APP_ROOT`. Keep `dependsOnModules` current whenever an integration spec needs another module at runtime. The preset workflow runs golden paths on relevant PRs, runs the full suite nightly, and reconciles one tracking issue per failing preset.

### Conditional Metadata (Folder + Test)

Use optional metadata to skip tests when required modules or external environment variables are not enabled.

- Folder-level metadata:
  - Add `meta.ts` or `index.ts` under any `__integration__/` subfolder
  - Supported module keys: `dependsOnModules`, `requiredModules`, `requiresModules`
  - Supported env keys: `requiredEnvVars`, `requiresEnvVars`, `requiredAnyEnvVars`, `requiresAnyEnvVars`
- Per-test metadata:
  - Add the same keys inside the `.spec.ts` file, or create sibling `TC-*.meta.ts`
- Inheritance:
  - Metadata is inherited from `__integration__/` root through nested subfolders, then test-level metadata is applied
- Behavior:
  - If any declared dependency module is not enabled, that folder/test is excluded from discovery and run
  - For tests that verify the absence of an optional peer or mock its routes, declare the peer in `optionalModules`. The coupling check recognizes the reference and discovery still runs the test with the peer disabled.
  - If any `requiredEnvVars` entry is missing or blank, that folder/test is excluded from discovery and run
  - If `requiredAnyEnvVars` is set and all listed env vars are missing or blank, that folder/test is excluded from discovery and run
  - Only use env metadata for tests that genuinely require external services. If the behavior can be stubbed or the model-backed subcase can be skipped inside the test, keep the test runnable without secrets.
  - Specs gated on a provider key or an app start mode (AI agents, MCP mutation modes, OTel export) are listed in [`gated-integration-tests.md`](gated-integration-tests.md), with the local command for each group and the code paths that require a run. Add a row there when you add such a spec.

Example folder metadata:

```ts
export const integrationMeta = {
  description: 'Sales flows requiring currencies module',
  dependsOnModules: ['sales', 'currencies'],
}
```

Example env-gated metadata for a truly live LLM test:

```ts
export const integrationMeta = {
  description: 'Live AI provider smoke',
  requiredAnyEnvVars: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
}
```

### Executable Test Rules

- Use Playwright locators: `getByRole`, `getByLabel`, `getByText`, `getByPlaceholder` — avoid CSS selectors
- If a matching scenario exists, reference it in a comment (e.g., `Source: .ai/qa/scenarios/TC-AUTH-001-*.md`)
- Keep tests independent — each test handles its own login
- Keep tests data-independent — do not rely on seeded/demo records being present
- Create required fixtures per test (prefer API setup), and always clean up created data in `finally`/teardown
- Ensure tests are deterministic/stable across retries and run order (no cross-test state coupling)
- Keep reusable helpers centralized in `packages/core/src/helpers/integration/` (importable as `@open-mercato/core/helpers/integration/*`), and re-export from module-local helper files when needed
- One `.spec.ts` file per test case
- MUST NOT leave broken tests — fix or skip with `test.skip()` and a reason

---

## How to Test Manually (AI-Driven via Playwright MCP)

### UI Testing

Use Playwright MCP to execute UI test scenarios. The browser automation handles navigation, form interactions, and visual verification.

```bash
# Example: Navigate and interact
mcp__playwright__browser_navigate({ url: "http://127.0.0.1:<ephemeral-port>/backend/login" })
mcp__playwright__browser_snapshot()
mcp__playwright__browser_fill_form({ fields: [...] })
mcp__playwright__browser_click({ element: "Submit button", ref: "..." })
```

**Workflow:**
1. Navigate to the target URL
2. Take a snapshot to identify element refs
3. Interact with elements (click, type, fill forms)
4. Verify expected results via snapshots or assertions

### API Testing (cURL)

Use cURL for direct API endpoint testing.

```bash
# Login and get token
curl -X POST http://127.0.0.1:<ephemeral-port>/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email": "admin@acme.com", "password": "secret"}'

# Authenticated request
curl -X GET http://127.0.0.1:<ephemeral-port>/api/customers/companies \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json"
```

---

## Default Credentials

These accounts are created via `mercato init` command:

| Role | Email | Password |
|------|-------|----------|
| Superadmin | `superadmin@acme.com` | `secret` |
| Admin | `admin@acme.com` | `secret` |
| Employee | `employee@acme.com` | `secret` |

**Note:** Superadmin has access to all features across all tenants (and its `auth.orgId` follows the `om_selected_org` cookie). Seeded `Admin` and `Employee` are shared, broad-privilege roles scoped to their home organization — do not rely on them for multi-org selected-vs-home tests (`createMultiOrgAdmin`) or permission-boundary tests (`createMinimalRoleUser`), and never mutate seeded roles from a test.

---

## Results Presentation

### For `yarn test:integration` (Headless)

Results are automatically generated:
- **Console**: Pass/fail summary with list reporter
- **JSON**: `test-results/results.json` — machine-readable for CI
- **HTML**: `test-results/html/` — interactive report (open with `yarn test:integration:report`)

### For AI-Driven Tests (Manual)

Present test results in a table format:

#### Test Run Summary

| Test ID | Test Name | Status | Notes |
|---------|-----------|--------|-------|
| TC-AUTH-001 | User Login Success | PASS | |
| TC-AUTH-002 | Invalid Credentials | PASS | |
| TC-AUTH-003 | Remember Me | FAIL | Session not persisted |
| TC-CAT-001 | Product Creation | PASS | |

#### Summary Statistics

| Metric | Count |
|--------|-------|
| Total Tests | X |
| Passed | X |
| Failed | X |
| Skipped | X |
| Pass Rate | X% |

#### Failed Tests Detail

For each failed test, include:
- **Test ID**: TC-XXX-XXX
- **Failure Step**: Step number where failure occurred
- **Expected**: What should have happened
- **Actual**: What actually happened
- **Screenshot/Evidence**: If applicable

---

## How to Manage Scenarios (Optional)

Scenarios live in `.ai/qa/scenarios/` and serve as documentation. They are NOT required for test generation. Window-wide `qa-scenarios-<date>.md` and `.html` reports from `om-auto-qa-scenarios` also live here; they are not `TC-*` test cases and must not be batch-converted into executable tests.

### Naming Convention

```
TC-[CATEGORY]-[XXX]-[title].md
```

- **TC**: Test Case prefix
- **CATEGORY**: Module category code (see category codes below)
- **XXX**: 3-digit sequential number
- **title**: Kebab-case descriptive title

### Category Codes

| Code | Category |
|------|----------|
| AUTH | Authentication & User Management |
| CAT | Catalog Management |
| SALES | Sales Management |
| CRM | Customer/CRM Management |
| ADMIN | System Administration |
| INT | Integration Scenarios |
| TRANS | Translations & Localisation |
| AUD | Audit Logs |
| CUR | Currencies & Exchange Rates |
| STAFF | Staff & Team Management |
| DICT | Dictionaries |
| DIR | Directory (Organisations & Tenants) |
| FORMS | Forms & Questionnaires (definitions, versions, submissions, distributions) |
| API-SYS | System & Maintenance APIs |
| API-ENT | Custom Fields & Entities APIs |
| API-BULK | Bulk Operations APIs |
| API-AUD | Audit & Business Rules APIs |
| API-SEARCH | Search & Lookup APIs |
| API-FT | Feature Toggles APIs |
| API-VIEW | Perspectives & Views APIs |
| API-ONBOARD | Onboarding APIs |
| API-AUTH | API Authentication & Security |
| API-ERR | API Error Handling & Edge Cases |
| API-DASH | Dashboard & Widget APIs |
| API-DOCS | OpenAPI & Documentation APIs |

### Scenario Template

```markdown
# Test Scenario [NUMBER]: [TITLE]

## Test ID
TC-[CATEGORY]-[XXX]

## Category
[Category Name]

## Priority
[High/Medium/Low]

## Type
[UI Test / API Test]

## Description
[Brief description of what this test validates]

## Prerequisites
- [Prerequisite 1]
- [Prerequisite 2]

## API Endpoint (for API tests)
`[METHOD] /api/path`

## Test Steps
| Step | Action | Expected Result |
|------|--------|-----------------|
| 1 | [Action] | [Expected] |
| 2 | [Action] | [Expected] |

## Expected Results
- [Final expected outcome 1]
- [Final expected outcome 2]

## Edge Cases / Error Scenarios
- [Edge case 1]
- [Edge case 2]
```

### Best Practices

1. **One scenario per file**: Keep tests atomic and focused
2. **Clear prerequisites**: List all setup requirements
3. **Specific steps**: Each step should be actionable
4. **Measurable results**: Expected results should be verifiable
5. **Include edge cases**: Document error scenarios and boundary conditions
6. **Set priority**: High for critical paths, Medium for standard flows, Low for edge cases
