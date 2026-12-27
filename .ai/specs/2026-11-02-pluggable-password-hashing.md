# Pluggable Password Hashing with Opt-in Argon2id

## TLDR

Staff (`auth`) and customer-portal (`customer_accounts`) passwords are hashed with `bcryptjs` cost 10, hard-coded at about a dozen call sites. This spec puts every password hash and verify behind one `passwordHasher` service in `@open-mercato/shared`, adds Argon2id as an opt-in algorithm (`OM_PASSWORD_HASH=argon2id`), and upgrades stored bcrypt hashes to Argon2id after a successful login. The default stays `bcrypt` cost 10: existing installs hash, verify and store exactly as before.

## Overview

- **Owner modules:** the service lives in `@open-mercato/shared` (`lib/auth/passwordHasher.ts`) because `auth`, `customer_accounts` and `onboarding` all hash or read `User`/`CustomerUser` password hashes and must agree on the format. `auth` registers it in DI as `passwordHasher`.
- **Consumers:** `auth` (login, password reset, user create/update commands, CLI `add-user`/`set-password`, setup), `customer_accounts` (login, signup, invitations, password change/reset, setup, demo accounts), `onboarding` (pending password hash that becomes the new user's hash).
- **Out of scope:** non-password secrets hashed with bcrypt (API keys, MFA OTP and recovery codes, SCIM tokens, checkout link passwords, agent client secrets). They are random high-entropy values, not user-chosen passwords, so the Argon2id rationale (memory-hard resistance to offline guessing) does not apply.

## Problem Statement

1. bcrypt cost 10 is below current OWASP guidance for new systems; Argon2id is the recommended default. Operators with compliance requirements cannot switch, because the algorithm is hard-coded in every call site.
2. Switching naively would lock out every existing user. A switch must keep existing bcrypt hashes valid and migrate them without forcing password resets.
3. The login flows equalize timing with a fixed bcrypt dummy hash (issues #2242, #2694). Any algorithm change must keep that property.

## Proposed Solution

`PasswordHasher` interface:

| Method | Behaviour |
|---|---|
| `hash(password)` | Hashes with the configured algorithm (`bcrypt` cost 10, or Argon2id with the configured parameters). |
| `verify(password, storedHash)` | Selects the verifier by the stored hash prefix. In Argon2id mode and bcrypt legacy opt-in mode, every outcome includes Argon2id work. For hashes with the current Argon2 version and lane count, the hasher budgets padding by lane-aligned memory blocks multiplied by passes. This includes historical hashes that trade higher memory for fewer passes or lower memory for more passes. The hasher adds at most one sequential operation in the same admission slot, on both match and mismatch. Padding stays within the configured memory and pass limits and within the remaining modeled work. Bcrypt-only mode continues to use one bcrypt comparison. A correct password costs as much as a wrong one, and a malformed or unknown hash spends the configured dummy work, so callers that reject after the check expose no password-validity timing oracle. |
| `needsRehash(storedHash)` | `true` when the stored algorithm differs from the configured one, or an Argon2id hash has another version, cost, salt length or output length. bcrypt hashes are never flagged while the algorithm is `bcrypt`, so the default writes nothing. |
| `equalizeTiming(password)` | Runs configured dummy verification work without account data. Login branches without a stored hash call it instead of a hard-coded bcrypt compare. |

Configuration (read once per process):

| Env | Default | Meaning |
|---|---|---|
| `OM_PASSWORD_HASH` | `bcrypt` | `bcrypt` or `argon2id`. Other values log a warning and fall back to `bcrypt`. |
| `OM_PASSWORD_ARGON2_MEMORY_KIB` | `19456` | Argon2id memory cost (KiB). |
| `OM_PASSWORD_ARGON2_TIME_COST` | `2` | Argon2id iterations. |
| `OM_PASSWORD_ARGON2_PARALLELISM` | `1` | Argon2id lanes. |
| `OM_PASSWORD_ARGON2_MAX_CONCURRENCY` | `4` | Process-wide concurrent Argon2 operations. |
| `OM_PASSWORD_ARGON2_MAX_QUEUE` | `64` | Argon2 operations allowed to wait; beyond it the hasher throws `PasswordHasherBusyError` and the staff and portal login routes answer `503` with `Retry-After: 1` and the generic message. |
| `OM_PASSWORD_ARGON2_LEGACY_VERIFY` | `false` | Keeps verifying stored Argon2id hashes while `OM_PASSWORD_HASH=bcrypt`; Argon2 then joins the work profile for every outcome. |

Rehash on login: after a fully successful staff login (`POST /api/auth/login`) or customer-portal login (`customer_accounts` `api/login.ts`), when `needsRehash` is true the password is hashed again and stored with a compare-and-swap update (`WHERE id = ? AND password_hash = <old hash>`), so a concurrent password change is never overwritten. The rehash is best effort: an error is logged and reported (`auth.password_rehash_failed`, `customer_accounts.password_rehash_failed`) and the login still succeeds. The update does not touch `updated_at`, so it never causes an optimistic-lock conflict for an admin editing the same user.

Dependency: `@node-rs/argon2` (napi-rs, Rust `argon2` crate). Prebuilt binaries for linux gnu/musl x64/arm64 (the `node:24-alpine` image), macOS and Windows ship as per-platform optional dependencies — no `node-gyp`, no install scripts. Next.js externalizes it by default (`server-external-packages`). It is imported lazily, only when Argon2id is configured or an Argon2id hash is verified; bcrypt-only deployments never load it. Considered: `argon2` (node-gyp-build prebuilds, heavier install surface, same speed) and `hash-wasm` (pure WASM, portable, but slower per hash at the same parameters, which costs login latency or forces weaker parameters).

Pluggability: `getPasswordHasher()` returns the process-wide instance built from env; `setPasswordHasher(custom)` replaces it (for example from an app's `di.ts`), and the `passwordHasher` DI registration always resolves the current instance.

## Architecture

```
auth / customer_accounts / onboarding call sites
        │  getPasswordHasher()
        ▼
@open-mercato/shared/lib/auth/passwordHasher
        ├── bcryptjs (static, as today)
        └── @node-rs/argon2 (lazy import, argon2id only)
```

No cross-module ORM relation is added; each module keeps updating its own entity.

## Data Models

None. `users.password_hash` and `customer_users.password_hash` are text columns that already hold variable-length strings; Argon2id PHC strings (~97 chars) fit.

## API Contracts

No route, request or response change. New public helpers in `@open-mercato/shared/lib/auth/passwordHasher` (additive): `PasswordHasher`, `getPasswordHasher`, `setPasswordHasher`, `createPasswordHasher`, `resolvePasswordHasherConfig`, `detectPasswordHashAlgorithm`. New DI key `passwordHasher` (additive). New optional methods `AuthService.rehashPasswordIfNeeded` and `CustomerUserService.rehashPasswordIfNeeded` (additive).

## Migration & Backward Compatibility

- Default storage behavior is unchanged: new hashes remain bcrypt cost 10 and successful bcrypt logins do not write. The bcrypt work profile is unchanged (one comparison per attempt) and Argon2 is never loaded.
- Existing hashes keep working under both settings; no migration, no forced reset.
- Turning `argon2id` on: new and changed passwords use Argon2id; bcrypt hashes upgrade on the next successful login.
- Turning it back off: a bcrypt-only process does not load Argon2, so stored Argon2id hashes are rejected within the uniform bcrypt work profile — an account-existence timing oracle is not introduced by a mixed rollback state. Operators can reset those passwords or set `OM_PASSWORD_ARGON2_LEGACY_VERIFY=true` while running in bcrypt mode. With legacy verification enabled, Argon2 joins the profile for every outcome and hashes are re-hashed to bcrypt on the next successful login.
- Older Open Mercato versions require bcrypt hashes. Before downgrading, set `OM_PASSWORD_HASH=bcrypt` and `OM_PASSWORD_ARGON2_LEGACY_VERIFY=true` on a version that supports both settings. Each successful login converts that user’s stored Argon2id hash to bcrypt. Reset the passwords of users whose Argon2id hashes remain before downgrading.
- Enterprise change-password and sudo re-authentication resolve the same shared hasher, so both bcrypt and Argon2id hashes work and password changes use the configured algorithm.
- No contract surface in `BACKWARD_COMPATIBILITY.md` is removed, renamed or narrowed.

## Integration Coverage

No API or UI path changes shape; staff and portal login add an additive `503` (generic body, `Retry-After`) for a full Argon2 queue. Unit tests cover the hasher (both algorithms verify, outcome-independent cold and warm work profiles per configured algorithm, no Argon2 on bcrypt-only paths, burst concurrency never above the limit, queue overflow rejection and recovery, unknown formats, complete `needsRehash` policy, safe config parsing, lazy load failure), `AuthService` and `CustomerUserService` rehash (success, tenant/organization-scoped compare-and-swap, failure never throws), enterprise change-password and sudo verification, and the updated timing-equalizer paths. Route tests run the real hasher through staff login (wrong password, unknown account, correct password on a deactivated or inactive-tenant account) and portal login (wrong password, unknown, inactive, locked, correct password on an unverified or concurrently locked account) and assert identical bcrypt/Argon2 operation counts, plus the 503 mapping. A PostgreSQL integration test covers both staff and portal login rehash followed by a session flush while a concurrent password reset wins.

## Risks & Impact Review

| Risk | Severity | Area | Mitigation | Residual |
|---|---|---|---|---|
| Timing side channel during mixed-algorithm migration or post-verification rejection | Medium | login enumeration, credential validation | `verify` and `equalizeTiming` use the configured work profile, with bounded padding for eligible Argon2id hashes. Bcrypt-only mode rejects legacy Argon2id hashes within the bcrypt floor. Legacy verification is opt-in and adds Argon2 to every outcome's profile | Padding approximates work. Hashes with a different version or lane count, hashes above the configured work budget, and gaps below the minimum valid padding still fall outside the mitigation. Lane alignment can also leave a small remainder. Covering all supported profiles requires a policy decision about migrating historical hashes or budgeting their verification separately. Rejected legacy Argon2id accounts require a reset until migrated under the rollback contract. |
| Native binary missing on an exotic platform | Medium | password verification | Prebuilt binaries cover supported deployment platforms; bcrypt-only deployments never load it; lazy-load failure surfaces a clear operator error | An unsupported platform cannot enable `argon2id` without a compatible custom hasher |
| Argon2id memory use under login bursts (19 MiB per concurrent operation) | Medium | server memory, availability | No Argon2 work on bcrypt-only deployments; a process-wide limiter caps concurrent Argon2 operations (default 4) and the wait queue (default 64), overflow answers 503 with `Retry-After`; burst tests assert the peak never exceeds the limit | Low; a sustained flood can make logins return 503 instead of exhausting memory |

## Final Compliance Report

- Tenant scoping: rehash updates include primary key, tenant ID, organization ID and old hash from the already-resolved user; no new query surface.
- No generated files, migrations, ACL features or events changed.
- Errors in the best-effort rehash are logged and reported through `getTelemetryRuntime()?.reportError`.

## Changelog

- 2026-11-02: Spec created with the implementation (opt-in Argon2id, transparent rehash, default bcrypt).
- 2026-11-03: Outcome-independent verify profile (closes the post-verification timing oracle), algorithm-aware profile (no Argon2 on bcrypt-only deployments), and a bounded Argon2 concurrency/queue limiter with 503 backpressure.
- 2026-11-02: Review hardening added scoped CAS updates, managed-entity flush safety, mixed-algorithm timing work, enterprise compatibility, safe Argon2 bounds, complete PHC policy checks and PostgreSQL race coverage.
- 2026-11-16: Rollback hardening — bcrypt-only processes reject stored Argon2id hashes inside the uniform bcrypt profile; `OM_PASSWORD_ARGON2_LEGACY_VERIFY` opts into verifying them with Argon2 in the profile for every outcome. Integration coverage: no route shape change; unit tests assert the uniform profile for both bcrypt modes and that the default rejects legacy hashes without loading Argon2.
- 2026-12-06: Added bounded verification-work padding for comparable lower-cost Argon2id credentials. Synthetic unit coverage checks work budgets, accepted historical credentials, and queue behavior.
- 2026-12-14: A padding failure is reported and no longer fails a correct login; unit coverage adds real `@node-rs/argon2` historical credentials and parallelism above one.
- 2026-12-15: Extended bounded Argon2id padding to same-version, same-lane profiles that trade memory for passes within the configured work budget. Synthetic and real `@node-rs/argon2` tests cover both trade-offs, upgrade eligibility and queue admission during padding.

## Opt-in complete-profile verification schedule (Refs #11489)

`OM_PASSWORD_VERIFY_SCHEDULE` is strict JSON, read by `resolvePasswordHasherConfig()` and used by the real `getPasswordHasher()` singleton. It adds optional `PasswordHasherConfig.verificationSchedule`; existing `PasswordHasher`, injected `Argon2Module.hash(password, Argon2idParams)` and dependency signatures remain compatible. Unset means the existing default, bounded padding and rollback behavior above. A schedule requires Argon2 creation mode or bcrypt with legacy Argon2 verification enabled. Removing this variable restores the old behavior; it never resets or modifies credentials.

The manifest has exactly `profiles` and `budgets`. Each Argon2 profile is `{algorithm:"argon2id",version,memoryCost,timeCost,parallelism,saltLength,outputLength}`; each bcrypt profile is `{algorithm:"bcrypt",cost}`. No hashes, salts, identities or account identifiers belong in the manifest. Argon2 versions are 16/19, memory is 8..2^32-1 KiB and at least 8*parallelism, passes 1..2^32-1, lanes 1..2^24-1, salt length 8..2^32-1 bytes, output length 4..2^32-1 bytes. These are native validity bounds, **not deployment capacity recommendations**. Bcrypt costs are 4..31. Unknown keys and duplicate profiles are errors. Include the configured creation Argon2 profile (v19, salt16, output32) and configured bcrypt cost, plus every historical profile required by the deployment. Repeated accounts do not add slots.

All budget fields are required positive safe integers, except `maxQueue` may be zero. No schedule budget defaults exist:

| Field | Validation |
|---|---|
| `maxProfileCount` | Number of distinct profiles must fit |
| `maxMemoryKiB` | Largest sequential Argon2 slot must fit |
| `maxWorkKiBPasses` | Three times the sum of requested memoryCost*timeCost must fit; bounds cold creation plus verification plus one post-eligibility rehash, and startup creation plus positive/negative verifier checks |
| `maxBcryptWork` | Three times the sum of 2^cost must fit, including cold creation and post-eligibility rehash or startup capability checks |
| `maxSaltLength`, `maxOutputLength` | Every Argon2 dummy allocation length must fit |
| `maxConcurrentMemoryKiB` | Largest slot memory times maxConcurrency must fit; excludes runtime/native overhead |
| `maxConcurrency` | Whole attempts admitted concurrently, 1..256 |
| `maxQueue` | Waiting whole attempts, 0..100000 |

Budgets are deterministic work proxies and memory bounds for **listed** profiles, not elapsed-time limits. Operators must supply measured CPU, memory including overhead, latency and admission budgets for their deployment. Bcrypt and Argon2 sums are independent work units. Creation hashing shares this admission limiter. Constructor validation is synchronous, before any native work. The singleton remains lazy for legacy consumers. The monorepo and standalone template serving instrumentation constructs `getPasswordHasher()` and awaits its optional additive `prepare()` capability before readiness when the schedule is configured. Preparation verifies each dummy with its random correct password and a wrong password, propagating verifier failures; custom adapters opting into schedules must provide equivalent preparation. Other serving hosts must await the same capability. Cold verification outside those serving hosts still initializes account-independent dummies within admission. Cold initialization is cached; failures clear the cache for retry. A concurrent cold attempt waits on the initialization promise while holding its own admission slot; initialization never acquires another slot.

Slots are ordered by the ASCII lexical profile key `argon2id:v:m:t:p:saltLength:outputLength` or `bcrypt:cost`, independently of input order. Every attempt runs all slots sequentially inside one existing admission slot, including bcrypt; only the real matching slot substitutes the stored hash. No early result return, recursive admission or old padding is used on this path. Native dummy options explicitly select algorithm, version, salt length and output length; generated PHCs are checked against the requested identity. An injected adapter that ignores these extra runtime options fails initialization rather than silently claiming coverage. Existing adapters without a schedule retain the old behavior.

An unlisted, parseable historical credential is verified **after** the complete schedule in that same slot. This preserves current acceptance, including historical bcrypt costs. A generic process-once warning signals the miss without logging profile or credential data. The fallback retains an extra-work timing residual and can exceed schedule memory/work bounds; no finite manifest can both bound every native-accepted imported credential and preserve unrestricted historical acceptance. Invalid native verification returns false and does not skip later slots. Native failures and malformed-but-parseable hashes can have different internal work even when invocation vectors agree. First successful bcrypt sign-in, final eligibility checks, best-effort rehash and scoped compare-and-swap remain unchanged.

### Coverage evidence and deployment prerequisites

The new shared native suite exercises all eight prior audit profiles: above-current work, differing lanes, v16, tiny padding gap, alignment remainder, equal work with a different shape, salt8/output64, and the padding control. Correct, wrong, absent, malformed and disabled dummy outcomes have identical ordered profile invocation vectors, including cold creation and warm calls. Additional tests cover complete bcrypt/Argon2 vectors, input reordering, duplicates, exact adapter options, missing-profile acceptance, rollback, native initialization/verification failure, queue overflow/recovery and concurrent admission. Staff/portal route regressions cover rejection eligibility under legacy and scheduled bcrypt/historical native credentials; existing rehash/CAS regressions remain relevant. These are synthetic fixtures and mocked route/service infrastructure, not production coverage or timing measurements.

Before claiming inventory completeness, an authorized operator must provide profile/count metadata for every staff/portal credential store, verify creation/import/update/custom-hasher paths maintain that manifest invariant, supply measured budgets (including cold initialization, rehash and process multiplicity), add startup preflight in the serving runtime, and run controlled end-to-end/load QA. This implementation obtains no production metadata. Production inventory-complete acceptance remains unverified without those inputs; authorized closing-link intent does not certify it. Equal invocation vectors do not prove constant wall-clock response time. No production limits, historical credential rejection or forced resets are introduced.

- 2026-12-17: Added opt-in exact complete-profile schedule, strict operator budgets, acceptance-preserving miss fallback, native synthetic vectors/admission coverage and explicit inventory/startup prerequisites. Refs #11489; residual remains until deployment coverage is demonstrated.

For an opted-in Node.js serving process, app and template instrumentation bootstrap app registration, await the enabled process-container initialization and acquire a disposable caller container so application DI overrides finish before selecting the active hasher. The selected hasher must provide `prepare()`; instrumentation awaits it and disposes the caller scope before readiness. This opt-in path therefore needs the normal application DI/database dependencies during startup. Configuration, selected-adapter and scope-initialization failures exit with a fixed, value-free diagnostic. Builds, edge runtimes and schedule-unset deployments retain their prior paths. Custom serving hosts must provide equivalent post-registration, pretraffic initialization.

- 2026-12-19: Preserve retryable verifier-capacity errors after scheduled and historical verification work; scrub fallback verifier failure telemetry without allowing telemetry failures to change authentication results. Serving-process integration was outstanding at this source cut; the later exact hosted receipts below supersede that status. Deployment-specific QA remains separate.

### Serving-process opt-in regression and qualified historical execution

`auth/__integration__/TC-AUTH-11489-serving-schedule.spec.ts` uses the existing ephemeral runner, scoped API fixtures, `dbFixtures.withClient`, and `startIsolatedAppInstance`. Before starting the opted-in serving process it creates fresh staff and verified portal actors and installs real synthetic bcrypt/current/eight historical native hashes only on those fixture IDs within their tenant and organization. The supported `isolatedAppInstanceUnavailableReason()` gate skips genuinely unsupported non-ephemeral environments before any native import or fixture creation. In an eligible ephemeral runner, `OM_INTEGRATION_TEST=true` and an explicit `DATABASE_URL` remain required; a missing database is an assertion failure, not a skip or fallback to developer environment files. The separate serving process receives the complete synthetic schedule and derived fixture-only budgets. Tests drive actual HTTP wrong, first correct and repeated login, protected session use/refresh and fixture-only stored-hash migration checks. Cleanup stops the dedicated instance and removes created actors/role. No hasher, login handler, session, MFA or interceptor is mocked or disabled by this spec.

The shared Playwright config assigns this process-bootstrap spec its existing 180-second extended-timeout lane; that timeout is not a resource-allocation grant. Execution requires a separately approved owned ephemeral app/build/DB/native allocation and compatible runtime policy. Normal hosted CI independently executed all 22 cases at the exact heads below. Those receipts do not qualify later source changes automatically; scoped mock/static checks on a later candidate are not serving-process acceptance or a replacement for its review/CI gates.

The accepted-login boundary is assessed separately: staff rehash occurs after session proof validation but before after-interceptor rejection/token replacement; portal rehash precedes its second-factor gate. Those existing contracts are unchanged here. A completed-authentication-only migration policy would require a separately reviewed change accounting for MFA finalization and interceptor semantics; the new unchallenged fixture journeys do not claim that broader boundary is resolved.

- 2026-12-20: Authored real serving-process opt-in staff/portal regression for pre-existing synthetic credentials. Fixture discovery/scoped types are resource-free checks; runtime execution was pending admission at that source cut; later hosted receipts below supersede that status. Preserved published PR ancestry and existing password/MFA/interceptor behavior.

### First browser-login regression source (2026-12-21)

Issue11462 reuses merged12072 on main/release; it does not require a new authentication contract or an MFA/interceptor redesign. The existing20 scheduled staff/portal serving cases have a qualifying first-attempt hostedPASS at publisheda39/checkout70d, including first-response persisted migration; this is not bare-mode or browser evidence.

The same integration spec now authors two additional first-browser-submission cases: scheduled mode and bare Argon2id with default creation parameters and no schedule. Each has a separate untouched bcrypt user created before opt-in and a dedicated fixture role granting only dashboards.view. Each starts with zero active fixture sessions, uses a fresh browser without injected auth cookies, submits exactly once through /login, checks immediate persisted migration, backend navigation, authenticated profile identity and one active session. Notice acknowledgement sets only notice cookies. Bare mode asserts the parent has no schedule variable, then uses the existing isolated-process helper without a schedule override; it never silently inherits opt-in. The additional browser/context/process teardown is scoped to the fixture. The original20 API actors are neither reused nor premigrated by these browser cases.

Both browser cases have independently qualified first-attempt hosted PASS receipts at `93b0aa599c` and `22270ce3d5`; neither receipt transfers to a later candidate. No local browser/app/DB/native/build or QA attempt is authorized by source authoring. Source-only type checks remain separate from local discovery, which requires the built shared bootstrap hook in an unbuilt worktree. Inventory/budget/timing/load inputs for #11489 and release runtime/MFA/interceptor qualification remain separate.

| Source head / actual checkout | Hosted run / shard job / results artifact | Qualified target result |
| --- | --- | --- |
| `a39dd924ba` / `70d9559c` | [50668717009 / 156350221252](https://github.com/open-mercato/open-mercato/actions/runs/50668717009/job/156350221252), artifact `17385670834` | 20 scheduled staff/portal API cases, all first-attempt PASS |
| `93b0aa599c` / `7557a647` | [50695557319 / 156434921386](https://github.com/open-mercato/open-mercato/actions/runs/50695557319/job/156434921386), artifact `17396281953` | 22 cases including scheduled and bare first-browser-login, all first-attempt PASS |
| `22270ce3d5` / `ae28c26f` | [50702783998 / 156457036793](https://github.com/open-mercato/open-mercato/actions/runs/50702783998/job/156457036793), artifact `17399355914` | 22 cases, all first-attempt PASS; shard 410 expected, 24 skipped, zero flaky/unexpected |

Each serving checkout's tree and producer/consumer build artifacts were bound to its source head. All 15 integration jobs passed at `22270ce3d5`, while overall CI failed separately on the host dispatcher fixture and currency module boundary. Accepted current-main prerequisites were reconciled at `af78aa7277`; its normal CI and the subsequent post-DI startup correction need their own results. No historical receipt is relabelled as execution of either later source.

- 2026-12-21: Validate the final DI-selected hasher after app/process-container registration, close the readiness caller scope, use value-free startup diagnostics, cover custom overrides with mock-only source tests, and use the supported non-ephemeral gate without skipping eligible failures. Restore independent harness routing/matcher changes to the accepted base; preserve its parity/budget fixes. Historical receipts above remain separate from this correction's validation.
