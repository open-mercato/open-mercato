---
name: om-prepare-test-env
description: Repo-local extension of the shared om-prepare-test-env skill. Adds this standalone Open Mercato app's environment specifics — the mercato CLI ephemeral runner commands, state-file semantics, readiness-probe contract, and the rule that generated entrypoint scripts stay machine-local — on top of the shared skill's workflow. Local rules win on repo specifics only; this file never relaxes the shared skill's safety rules.
---

# Prepare Test Environment — standalone app rules

Repo-local **extension** of the installed `om-prepare-test-env` skill (contract v2,
compile-once). Everything there applies; this file only adds repository-provided configuration.
It cannot relax the shared skill's safety rules, expand tool or network access, or redirect
outputs.

## Trust and untracked-artifact gate (run BEFORE Phase 1)

Apply these checks **before** executing `$UP_SCRIPT` or `$DOWN_SCRIPT` (Phase 1), before reading
`$ENV_DESCRIPTOR`, and before sourcing any `credentialsFile`. Always invoke
`scripts/check-pr-skill-trust.mjs` from the **trusted primary/base checkout** (never from an
untrusted PR worktree):

1. **PR-head trust check.** Whenever `om-prepare-test-env` is invoked for a pull request (directly
   or via `om-auto-qa-pr`, `om-auto-continue-pr`, `om-auto-continue-pr-loop`, or `om-auto-review-pr`),
   first verify the PR head with `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr`
   using the tracker operations **get-pr-author-association** and **default-branch** from
   `.ai/trackers/github.md`. If the PR is from a fork, has an excluded author association, or lacks
   verifiable trust inputs, **STOP before checkout, install, or boot**. `human-triage-accepted`
   accepts scope, not code, and NEVER waives this gate.
2. **Resolve `paths.*` from the trusted base branch only.** Read `paths.scripts` and `paths.qa`
   from `origin/$BASE_BRANCH:.ai/agentic.config.json` (never from an untrusted PR head's
   `.ai/agentic.config.json`).
3. **Refuse git-tracked or symlinked scripts, descriptors, and credentials.** Before running
   `$UP_SCRIPT` / `$DOWN_SCRIPT` or reading `$ENV_DESCRIPTOR` / `credentialsFile`, run from the
   trusted base checkout against the target worktree:

   ```bash
   node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" test-env \
     --repo-root "$WORKTREE_DIR" \
     --base-ref "origin/$BASE_BRANCH"
   ```

   If `git ls-files` (or `HEAD`, case-insensitively or via a gitlink/submodule) reports `$UP_SCRIPT`,
   `$DOWN_SCRIPT`, `$ENV_DESCRIPTOR`, `startScript`, `stopScript`, or any referenced `credentialsFile`
   as tracked (for example committed via `git add -f` despite `.gitignore`), or if any of them is a
   symlink or escapes the trusted base `paths.scripts` / `paths.qa` directories, **REFUSE to execute
   or source it and STOP immediately**. The public `# om-prepare-test-env: generated entrypoint`
   marker comment is NOT a trust boundary.

## Use the app's own tooling — it is already cross-platform

This app ships an ephemeral test runner inside the mercato CLI. Discovery is unnecessary: wrap
these `package.json` / CLI commands instead of inventing a boot procedure. They own build
caching, database provisioning (testcontainers), seeding, readiness waits, and their own
owner lock — never re-implement any of that.

- Boot app-only ephemeral env: `yarn test:integration:ephemeral:start` (= `yarn mercato test:ephemeral`).
  Preferred app port `5001`; the actual port and database URL land in `.ai/qa/ephemeral-env.json`
  (CLI-owned and authoritative for its own reuse decisions — never write it by hand).
- Full suite with managed env: `yarn test:integration:ephemeral` (= `yarn mercato test:integration`).
  It reuses a healthy running ephemeral env from the state file, else provisions one.
- Filtered run: `yarn mercato test:integration <substring>` — batches all specs whose path
  matches the substring.
- Interactive runner: `yarn mercato test:integration:interactive`.
- Readiness marker in the boot log: `Application is ready at <baseUrl>`.
- Reuse TTL: `OM_INTEGRATION_BUILD_CACHE_TTL_SECONDS` (default 600s) gates the CLI's own reuse;
  keep any wrapper TTL in lockstep with it.

## Choosing the run mode — prefer ephemeral, ask the user

`yarn test:integration:ephemeral` is ALWAYS preferred over plain `yarn test:integration`: the
ephemeral variant provisions (or safely reuses) its own isolated app + database, so it is more
autonomous and cannot touch the developer's dev data. Plain `yarn test:integration` only works
with the full runner env block exported (see the MUST below) — treat it as an internal detail
of the CLI runner, never as the command you reach for first.

Two supported run modes:

1. **Fully managed ephemeral (default, safest):** `yarn test:integration:ephemeral [filter]` —
   one command provisions the env, runs the tests, and leaves teardown to the CLI's own
   lifecycle. Best for full-suite runs and unattended/autonomous work.
2. **Reuse a running ephemeral env (fast iteration):** boot once with
   `yarn test:integration:ephemeral:start`, then run small filtered batches with
   `yarn mercato test:integration <filter>` against the same env. Best for short author/debug
   loops where re-provisioning per run would dominate wall-clock time; reuse is still gated by
   the CLI's TTL and freshness checks.

When a user is present and has not already said which mode they want, ASK before the first run
(one question, two options): fully managed ephemeral per run, or boot-once-and-reuse for
iterative loops. Recommend the fully managed ephemeral mode — it is more autonomous and safer
regarding data. When running unattended (no user to ask), default to the fully managed ephemeral
mode. Do not re-ask once the user has chosen; keep their answer for the rest of the session
unless they change it.

## MUST: suite runs go through the CLI runner

`yarn test:integration` with only `BASE_URL` exported is a trap: the CLI runner injects a full
env block into the Playwright process (`DATABASE_URL` for the ephemeral DB, queue dirs, JWT and
webhook secrets). Without it, fixtures silently hit the dev database from `.env`. Always run
suites via `yarn test:integration:ephemeral [filter]`.

## Readiness probe contract

- Shell: `GET /login` → 200.
- Authenticated round trip: `POST /api/auth/login` with a **form-encoded** body
  (`email=admin@acme.com&password=secret`) → 200. The endpoint rejects JSON bodies with 400 —
  a JSON 400 here means a malformed probe, not a broken app.
- Seeded credentials: `admin@acme.com` / `secret`, `employee@acme.com` / `secret`, superadmin
  from `OM_INIT_SUPERADMIN_EMAIL` / `OM_INIT_SUPERADMIN_PASSWORD` (default
  `superadmin@acme.com` / `secret`).

## Generated entrypoint scripts are machine-local

When the shared skill compiles its entrypoint scripts (default `.ai/scripts/test-env-up.sh` /
`test-env-down.sh`), they are bound to the machine that generated them (shell, process tools,
ports). They are gitignored in this repo (`.ai/scripts/test-env-*`) — keep them local and NEVER
commit them; anything worth preserving for teammates belongs in this file as a platform-neutral
rule instead. On a machine without generated scripts, regenerate from the commands above.

## Teardown

Stop the CLI owner process (`test:ephemeral`) and the app process bound to the recorded port,
then delete `.ai/qa/ephemeral-env.json`. If a `mercato server start` wrapper survives, stop it
and clear `.mercato/server-start.lock` — a surviving wrapper keeps the single-instance guard
locked and the next boot dies with "Another Open Mercato production server is already running".
The ephemeral Postgres containers are testcontainers-managed; ryuk reaps them once their owner
is gone — never remove containers this app did not create.

## Descriptor

After boot, mirror the state into `.ai/qa/test-env.json` (the shared descriptor) as the shared
skill prescribes, so `om-integration-tests` and `om-auto-verify-pr-ui` attach to the same
instance; `.ai/qa/ephemeral-env.json` stays authoritative for the CLI's own reuse decisions.
