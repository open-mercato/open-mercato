---
pr: 12706
---

## Bounded deferred shutdown hooks and CLI natural-exit execution (#12706)

No database migration.

- **Behaviour change (CLI natural exit):** Returning `mercato` CLI commands (and scripts calling `flushBeforeExit()` from `@open-mercato/cli/lib/flush-before-exit`) now invoke `runDeferredShutdownHooks()` once on natural exit, between the coalesced broadcast flush and the telemetry flush. Previously, hooks registered via `registerDeferredShutdownHook()` ran only on `SIGTERM`/`SIGINT` or worker drain and were skipped when a CLI command returned normally.
- **Action for custom modules registering deferred shutdown hooks:** Ensure hooks registered via `registerDeferredShutdownHook()` are safe and idempotent when invoked at the end of short-lived CLI commands, and pass `{ deadlineMs }` when a hook performs network or external I/O work that must not block process exit indefinitely.
- **Additive API (`@open-mercato/shared/lib/runtime/deferred-shutdown`):** `registerDeferredShutdownHook(id, hook, options?)` now accepts an optional `DeferredShutdownHookOptions` (`{ deadlineMs?: number }`). Hooks that exceed their deadline are abandoned with one warning log and one telemetry error (`runtime.deferred_shutdown_timeout` with `hookId` and `deadlineMs`) without blocking remaining hooks or changing the exit code. Hooks registered without `deadlineMs` behave unchanged.
