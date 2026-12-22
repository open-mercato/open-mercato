# Confirm and scope destructive CLI resets

Issue: [#11154](https://github.com/open-mercato/open-mercato/issues/11154)

## 📝 TLDR

Operators resetting an Open Mercato app need to verify which database they are about to erase. Both reset commands will display the redacted target, its schema and the table count before mutation. Reinstall will also limit its Redis fallback to the selected logical database.

## 📝 Problem Statement

Independent apps can share PostgreSQL defaults and Redis infrastructure. Reinstall can erase the wrong PostgreSQL database without warning and can currently clear every logical database on the Redis server.

## Resolved assumptions (autonomous defaults)

| Question | Decision |
| --- | --- |
| Should the feature include per-app infrastructure defaults? | Keep existing defaults. This issue is scoped to the destructive reset commands and the callers that invoke them. |
| Should greenfield gain an interactive prompt? | Retain its existing explicit approval requirement and correct help to describe `--yes` and `-y`. |

## 📝 Proposed Solution

Show the connected database, schema and number of tables selected for reset. Reinstall accepts the exact database name from an interactive terminal or explicit `--yes`. During the 0.12.x bridge, legacy non-terminal reinstall remains accepted with a localized warning before mutation. Greenfield continues to require `--yes` or `-y`. Apply PostgreSQL changes through the current reset paths after consent. Keep prefix-based Redis deletion and use `FLUSHDB` with the configured Redis connection when there is no prefix.

## 📝 Delta

### Capability: destructive-cli-reset

#### MODIFIED Requirement: Reinstall approval
Reinstall SHALL display a redacted target, schema and table count before mutation. Terminal invocations require explicit consent; existing non-terminal invocations retain a deprecated compatibility bridge throughout 0.12.x.
- WHEN stdin is a terminal and the operator enters the exact connected database name, or the invocation supplies `--yes`
- THEN the eligible reinstall proceeds
- WHEN terminal consent is missing, mismatched, interrupted, or input closes
- THEN reinstall stops before SQL writes, Redis mutation, and initialization
- WHEN stdin is not a terminal and --yes is absent during the 0.12.x bridge
- THEN a localized deprecation warning precedes mutation and the legacy reinstall continues through every existing safety gate

Frozen by: `packages/cli/src/__tests__/init-encryption-gate.test.ts`

#### MODIFIED Requirement: Greenfield approval
Greenfield SHALL display the redacted target, schema and table count before applying its existing approval requirement.
- WHEN the invocation lacks `--yes` or `-y`
- THEN the command exits nonzero and preserves tables, migrations and snapshots
- WHEN explicit approval is supplied
- THEN the command cleans its existing artifacts, drops the previewed tables and regenerates and applies migrations

Frozen by: `packages/cli/src/lib/db/__tests__/commands.test.ts`

#### MODIFIED Requirement: Redis reset scope
Reinstall SHALL limit the Redis reset to keys under `REDIS_KEY_PREFIX` when configured, or the selected logical Redis database otherwise.
- WHEN no prefix is configured and the Redis URL selects DB 3
- THEN the command issues `FLUSHDB` through the DB 3 client
- WHEN the ephemeral launcher supplies an ownership proof and confirmation
- THEN the CLI verifies its disposable database ownership and skips the Redis reset

Frozen by: `packages/cli/src/__tests__/redis-reinstall-reset.test.ts` and `packages/cli/src/__tests__/init-ephemeral-database.test.ts`

## 📝 Architecture

The CLI reads `current_database()`, `current_schema()` and the schema's table list on the connection that drops the tables. The existing target formatter omits URL credentials and query parameters. Both reset paths qualify table names with the inspected schema. Reinstall retains its vector relation checks and its encryption preflight before DROP. A missing reinstall database is previewed with zero tables and no schema before creation. If tables appear or the inspected database name differs from that preview, reinstall exits before DROP.

Forward `--yes` through the developer launchers only when supplied by the operator. Compact destructive launches stream output so the preview reaches the operator. Standalone reinstall lets the CLI apply migrations and fill the initial encryption key after consent. The authenticated ephemeral launcher supplies `--yes` together with its existing private ownership proof, which is still checked on both connections.

## 📝 Data Models and API Contracts

No schema changes or HTTP endpoints. The CLI keeps both command names and their existing flags, with `--yes` added to reinstall.

## 📝 Risks & Impact Review

- **High, unattended destructive entry points.** Older non-terminal scripts continue during 0.12.x with a warning and can still erase the resolved target without consent. Operators must audit their targets and add explicit approval before adopting a future mandatory-consent minor. The upgrade note lists the supported forms. The reset remains destructive after approval.
- **High, shared Redis.** `FLUSHDB` clears every key in the selected logical DB if no prefix is configured. Apps that share a logical DB can configure separate prefixes.
- **Medium, unavailable PostgreSQL.** If the CLI cannot inspect the target, reset stops before DROP or migration file cleanup. An eligible missing database can still be created by reinstall after consent.

## Migration & Backward Compatibility

Operator-authorized design revision (2026-12-17): use the ordinary deprecation protocol instead of an emergency waiver. Preserve non-terminal implicit approval through at least the 0.12.x minor release, annotate the narrow legacy helper `@deprecated` with `earliest-removal=0.13.0`, and warn before mutation. Removal is a future change no earlier than 0.13.0, after verifying the bridge shipped for at least one minor; no automatic date/version cutoff is included here. Terminal confirmation is retained.

Update unattended invocations to supply `--yes`. Monorepo Turbo wrappers require `--` before forwarded flags. Greenfield's existing `--yes` and `-y` remain valid. There are no data migrations or changes to configuration defaults. See the [upgrade note](../../upgrade-notes/unreleased/2026-12-15-destructive-database-reset-confirmation.md).

## Integration Coverage

Mocked CLI tests exercise legacy non-terminal acceptance/deprecation ordering, encryption rejection on the legacy route, terminal refusal, typed consent, affirmative flags, percent-encoded missing database names, target redaction and ordering, the missing-database path, Redis selection and ephemeral ownership checks. Stubbed launcher tests cover monorepo and standalone argument forwarding, including the absence of inferred approval. This change has no HTTP or browser paths. The self-contained live harness `packages/cli/tests/reset-live.py` runs the actual source CLI against newly created loopback-only PostgreSQL16/Redis7 containers and real PTYs, checks sibling-schema/database/prefix preservation and refusal postconditions, and removes its containers/anonymous volumes in finally. Run each `--round 1|2|3` with `--node <Node24>`, `--tsconfig <source-mapped config>`, and `--evidence <output-directory>`. This tests the reset segment; its empty-module standalone fixture does not establish full module initialization or built distribution coverage.

## 📋 Phasing and Implementation Plan

1. Use the existing reset command and Redis helper test fixtures to cover target inspection, approval and Redis scope.
2. Forward explicit approval through the launcher paths and test that ordinary setup retains its existing initialization path.
3. Validate with focused CLI and launcher tests, check CLI types, and document the new invocation requirement.

## Final Compliance Report

The implementation uses the existing maintenance connection, target formatter, encryption gate and Redis prefix resolver. It adds no dependencies or production configuration changes. Validation includes271 focused tests, strict192-file CLI source types and three actual disposable PostgreSQL16/Redis7/PTY rounds (21/21) at2d81b263f6. The fenced empty-module fixture completes reset/generation/empty migrations, then full application bootstrap fails with an undefined constructor; real module-graph initialization and compiled distribution remain unverified. Native author reviews are COMMENT evidence, not independent approvals. Current-head CI and human QA remain separate; no waiver is granted.

## Changelog

- 2026-12-15 — Implemented reset previews, reinstall approval and logical database scoping for the Redis fallback.

- 2026-12-17 — Authorized one-minor non-terminal compatibility bridge (0.12.x; earliest removal 0.13.0), retaining terminal consent and reset scope.
