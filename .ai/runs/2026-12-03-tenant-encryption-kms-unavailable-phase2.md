# Execution plan — tenant encryption KMS-unavailable policy, Phase 2 (policy and enforcement)

Source doc: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md (Phase 2, as revised on spec PR #11602, D27–D43)
Spec PR: #11602 (design-only; the spec document merges through it)
Stacked on: #11582 (Phase 1, branch `feat/tenant-encryption-kms-unavailable-phase1`) — this PR stays a draft and targets that branch until #11582 merges, then it is retargeted to `main`.

## Goal

When tenant data encryption is on and no usable write key is available, writes are refused with `503 ENCRYPTION_UNAVAILABLE` (default policy `reject`) instead of silently storing plaintext; `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` keeps today's behaviour. Reads follow the key cache and never hand out ciphertext or call Vault per row while it is down. `mercato init`, the starter and the dev launchers fail fast or fill a key on a fresh install.

## Scope

Phase 2 of the spec, Steps 1–13 including 10a. The spec's Phase 2 section is authoritative for each Step's detail and its test list; line references there are re-grepped at implementation time (spec freeze rule).

## Non-goals

- Phase 3 (no derived-key writes when Vault is configured).
- Hook-bypassing writers on mapped entities (`customers/cli.ts`, example `todos` command) — documented, separate ticket.
- Changing the API dispatcher's dropping of error headers (D29, documented limitation).
- Read-side residual under a selected driver (D43) — docs only.

## Implementation Plan

### Phase 1: Foundations
- 1.1 Characterization tests for today's plaintext-on-no-key behaviour (spec Step 1).
- 1.2 `resolveEncryptionUnavailablePolicy()` + jest base config test key (spec Step 2).
- 1.3 `EncryptionUnavailableError` + `CrudHttpError.headers` forwarded by the factory (spec Step 3).

### Phase 2: Write enforcement
- 2.1 `requireWriteDek` in `TenantDataEncryptionService`; `encryptEntityPayload` write path (spec Step 4).
- 2.2 Subscriber `encrypt()` / `resolveWriteDecision` / `beforeUpdate` (spec Step 5).
- 2.3 Remaining write paths, route error mapping, public routes, `isEnabled()` repository gate (spec Step 6).
- 2.4 `runWithPinnedWriteDek`, `CommandBus` pin, `logCrudAccess` pre-check, `auth: null` contexts (spec Step 7).

### Phase 3: Reads follow the cache
- 3.1 Cache-only read keys, query-engine rethrow, moved decrypt gates, index-doc custom fields (spec Step 13).

### Phase 4: Integration coverage
- 4.1 Fake-Vault pg integration tests: people CRUD, logins, tenant creation (spec Step 8).

### Phase 5: Boot, init and fresh install
- 5.1 Boot banner with `describeMode()` + policy (spec Step 9).
- 5.2 `mercato init` preflight, `setupInitialTenant` DEK-first (spec Step 10).
- 5.3 Fresh-install key fill helper and call sites (spec Step 10a).
- 5.4 Compose env mapping (spec Step 11).

### Phase 6: Docs and agent rules
- 6.1 `.env.example`, encryption docs, `UPGRADE_NOTES.md`, `BACKWARD_COMPATIBILITY.md`, `packages/shared/AGENTS.md` (spec Step 12).

## Risks

- Very wide surface (core, shared, search, agent_orchestrator, cli, starter, create-app). Mitigation: per-Step unit tests, the repository `isEnabled()` gate, the full validation gate.
- Setting a jest test key changes container-booting suites' raw-SQL assertions; the PR lists the suites whose results changed.
- Stacked on an unmerged PR: rebases on #11582 may be needed.

## Progress

PR: #11616

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Foundations

- [x] 1.1 Characterization tests for today's plaintext-on-no-key behaviour — 99d0f5b362
- [x] 1.2 Unavailable policy resolver and jest test key — baaff20f99, 20d792bc07
- [x] 1.3 EncryptionUnavailableError and CrudHttpError headers — baaff20f99, d7b91357fc

### Phase 2: Write enforcement

- [x] 2.1 requireWriteDek and encryptEntityPayload write path — 2e5708f850, 38e3c9a8cd
- [x] 2.2 Subscriber write decision — 4af90406a2
- [x] 2.3 Remaining write paths, route mapping and isEnabled gate — 61a3c3c8a3, 5ed0950b1b, a0c6a5adcf
- [x] 2.4 Write-key pin for commands and access-log pre-check — df5242d2d9

### Phase 3: Reads follow the cache

- [x] 3.1 Cache-only read keys and moved decrypt gates — 821cbc7ab6

### Phase 4: Integration coverage

- [x] 4.1 Fake-Vault pg integration tests — 0167c91474

### Phase 5: Boot, init and fresh install

- [x] 5.1 Boot banner — 24fbb89c48
- [x] 5.2 mercato init preflight and DEK-first tenant setup — 3a40429400, cb9b452df3, 0b6ae20674
- [x] 5.3 Fresh-install key fill — 2993098769
- [x] 5.4 Compose env mapping — 545535d0ed

### Phase 6: Docs and agent rules

- [x] 6.1 Docs, upgrade notes, BC entry and shared agent rules — f1172bc4f5, 9070ae77c3

### Phase 7: Sync with the spec revised on #11602 (after `cb598f2ecb`)

- [x] 7.1 D41 `strictProvider` and D42 reversal (`serviceKeys.ts` write bridge, read gate accepts `getDek`)
- [x] 7.2 Read side: D37 widened, D48 search 503, Step 13a `readKeyListingIsComplete`
- [x] 7.3 D45 public auth routes and Step 8 signup / selected-driver pg tests
- [x] 7.4 D39, D40, D44, D46, D47 launchers, `turbo.json`, `dev-ephemeral`, devcontainer
- [x] 7.5 Docs, upgrade notes, compatibility change record (#11665 location)
