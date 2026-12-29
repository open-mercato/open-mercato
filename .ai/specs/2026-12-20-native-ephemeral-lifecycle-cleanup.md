# Native ephemeral lifecycle cleanup

## TLDR

Retain producing-phase outcomes and known container identities before observers/initialization, and attempt independent cleanup stages after startup, stop, observer or lock-release failures. Add an optional one-driver-call policy while preserving ordinary three-attempt port-binding retries. Full strict native lifecycle remains unsupported and refuses before the start function's Docker/context/lock/native-import/start operations.

## Overview

This corrects local lifecycle defects in the existing CLI integration runner. It does not supply a supervisor, input decoder, new CLI command or executable currency QA controller. The immutable currency baseline and all prior proof packets are unaffected.

## Problem Statement

A rejected database startup promise was converted to null during stop, so no known failed-start resource cleanup was attempted. Database stop failure skipped state clearing. Runtime-lock release failure skipped setup-lock release and shutdown-handler disposal. A binding rejection could lose its original cause when immediate stop also failed. Produced outcomes and hook identities had no retained journal before external consumers.

## Proposed Solution

A producer-owned in-process lifecycle journal records phase start/success/failure, supported container hook IDs and actual child exit fields. Admission hooks run before their phase task; successful/failed task outcome is recorded before event observers. Observers cannot prevent independent owned cleanup. Recorded failures reach the existing optional telemetry bridge; reporting failures are retained without interrupting teardown.

The native loopback wrapper accepts optional `maxStartAttempts: 1 | 3`, default3. Only recognized port-binding timeouts retry, up to that configured number of calls to the underlying driver start. Cleanup failures stop retry rather than permitting an owned leak to be hidden by a later success. This is not a bound on daemon allocations or lower transport retries.

## Architecture

`native-lifecycle.ts` contains the resource-free journal, independent cleanup orchestration and existing boot pipeline (re-exported at its original integration import path). `integration.ts` uses these functions at actual producing/cleanup call sites. Its ordinary managed path records package build/generate/database/init/app build/app start outcomes and real Node child exit values without inventing birth, ownership or session data.

The existing native driver's supported containerCreated hook supplies an ID after copy/network steps. The wrapper records that ID before notifying consumers. A failed start attempts stop and volume-removing removal independently for each known ID. A successful response's actual getId is also retained before returning to the caller. Real404 responses can report that one known container absent; this is not an all-resource cleanup certificate. Cleanup outcomes are retained once per known ID, not reset/replayed as a new attempt.

The managed stop path independently attempts every captured boot process, application termination, startup settlement, database stop, known-ID fallback cleanup, state clearing, runtime lock release, setup lock release and handler disposal. Startup rejection is retained separately from cleanup failures. Original boot errors remain the thrown error when no additional failure exists; additional failures use NativeLifecycleError with the original error as cause and phase-indexed failures. Cleanup failure never becomes successful stop. A final setup-lock release failure after a ready environment also tears down that environment before rejecting; after a prior boot failure the original cause and release failure are retained without repeating teardown.

## Data Models

No persistence, migrations, entities or new monetary data. Snapshot entries are immutable in-process metadata: sequence, phase, outcome and optionally actual container ID or Node child PID/exitCode/signal fields. Unknown values stay null/absent. Snapshot fullNativeCoverage is always false. Private retained failure entries hold original error objects for the thrown aggregate; no raw error serialization or journal file is added.

## API Contracts

- LoopbackPostgresContainer(image, options?) remains compatible with existing one-argument construction and chaining. Optional options contain maxStartAttempts and lifecycle.
- startEphemeralEnvironment keeps all existing options/required handle fields; it adds optional databaseStartAttempts, nativeLifecycle and strictNativeLifecycle. Returned owned handles add an optional getNativeLifecycleSnapshot method. Existing reused handles need not supply it.
- Any defined strictNativeLifecycle request refuses at function entry before Docker/context/lock/dynamic native import/start. The standalone pure preflight is available before importing the integration module. Existing integration module initialization is not claimed free of all side effects; no backend is imported/started by the strict path.
- EphemeralBootPipelineOptions and executeEphemeralBootPipeline remain available from their original integration import path. The lifecycle option is additive; without it the same concurrent/sequential/cached/prebuilt task order is retained.
- Admission/event callbacks are advisory programmatic hooks, not authenticated grants, deadlines, cancellation, process ownership or attempt leases. No schema-shaped object enables strict native execution.

## Migration & Backward Compatibility

No required field/signature/import path/default/CLI selector is removed. Ordinary default3 retry behavior is covered, including retaining transient failures without corrupting subsequent retry classification. Downstream callers need no migration. Stop now truthfully rejects if a previously suppressed process/observer/lock cleanup stage failed; callers should inspect NativeLifecycleError.failures and cause. Owned known-ID cleanup failure stops another retry, preserving that failure rather than claiming success. No compatibility/security waiver or currency-header contract decision is made.

## Risks & Impact Review

| Risk | Mitigation / residual limit |
|---|---|
| Pre-hook or lost-create-response allocation | No ID invented/census/interception. Strict entry refuses; full native coverage remains false. |
| Stop fails or container is already absent | Removal still attempted independently; actual404 is retained as an absence response. Stop/remove errors retained separately. No independent storage/helper/session coverage promised. |
| Observer or telemetry failure | Producer record precedes callback. Cleanup bypasses admission veto, continues every stage and retains callback/reporting errors. |
| Hung callback/IO or late descendant | No new cancellation/lock/supervisor guarantee; strict mode refuses. Ordinary managed operations retain their existing timeout/native dependencies. |
| Compatibility/typing/platform | Source and resource-free regressions only; actual12.0.4 native behavior, compiled exports/build, complete CLI typecheck and app/financial integration are not validated by these tests. |

## Validation

Resource-free focused tests fully mock Testcontainers and telemetry. They cover default local/remote binding behavior/default3 retries, optional1 call, known-ID early failure, observer failure cleanup, stop/remove failure retention/404, original binding error, rejected startup, every independent cleanup stage, state/setup/disposal after failures, phase admission, recorded child exits, ordinary boot order and no init after observer failure. No tests invoke Docker/app/DB/browser/providers or allocate a native environment.

No new user-facing module/API/UI paths are added. Existing actual API/financial/native/current-head CI/formal/header gates remain open. No old QA allowance, counter, receipt or spent budget is reset or reused.

## Final Compliance Report

Source-only bounded technical correction; no production dependency, discovery/generator/command selector, tenant/RBAC/API/Money/tax/shipping/snapshot/UOM change. Qualified12.0.4 readings support only the used hook/getId/container stop/remove APIs. Native source observations before the hook, lost responses and independent helper/storage/session cleanup remain unavailable. Supervisor and input admission remain separate follow-ons. No native execution, build/install/generate, QA allocation, publication/push/CI rerun/merge/backport/release or recovery action is implied.

## Changelog

- 2026-12-20: Implement supported journal, optional start-call policy and independent native/managed cleanup; document compatibility and remaining strict dependencies.
