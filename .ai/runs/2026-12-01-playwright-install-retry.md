# Execution plan — playwright-install-retry

## Goal

Stop CI jobs from failing before any test runs when `playwright install --with-deps chromium` hits a transient Ubuntu apt mirror failure.

## Context

On PR #9424 (run 46666097676) the `Boot crm` and `Boot wms` jobs of `.github/workflows/preset-boot.yml` failed while installing browser system dependencies: apt timed out fetching font packages from `security.ubuntu.com` ("Could not wait for server fd", "Unable to fetch some archives, maybe run apt update or try with --fix-missing?"), Playwright reported "Failed to install browsers" and exited 100. No application code was involved. The same one-shot install exists in four workflows.

## Scope

- New `scripts/ci/playwright-install-with-retry.sh`, modeled on `scripts/ci/yarn-retry-on-install-crash.sh`: runs the given install command; retries (default 3 attempts, short backoff) only when the output carries an apt fetch-failure signature, refreshing apt package lists before each retry; any other failure exits immediately with the original code.
- Use it at every `playwright install --with-deps chromium` call site: `.github/workflows/ci.yml`, `preset-boot.yml`, `snapshot.yml`, `npm-snapshot-preview.yml`. Existing cache guards and the chromium-only scope stay unchanged.
- Tests in `scripts/__tests__/` for the wrapper contract (retry on apt fetch failure, no retry on other failures, give up after the attempt limit) and for the wiring (every workflow install goes through the wrapper).

## Non-goals

- No change to which tests run, the browser set, or caching.
- No apt mirror or runner image changes.
- No change to other install steps (yarn, npm).

## Risks

- Too broad a retry pattern would hide real failures — keep the signature list to apt network fetch errors and exit immediately on anything else.
- The apt refresh needs `sudo`; it is best-effort and never fails the step by itself.

## Progress

PR: #11440

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Retry wrapper

- [x] 1.1 Add playwright-install-with-retry.sh — 9dc2026e83
- [x] 1.2 Cover the wrapper contract with tests — d801c76d35

### Phase 2: Wire the workflows

- [x] 2.1 Route every Playwright browser install through the wrapper — 8df46008e8
- [x] 2.2 Guard the wiring with a workflow test — d801c76d35
