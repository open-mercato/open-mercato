# Capability: command-bus-telemetry

Gives operators and performance engineers per-command OpenTelemetry spans and duration histograms for every resolved `CommandBus.execute()`, redo, and `CommandBus.undo()` call without per-module instrumentation.

## Requirement: CommandBus span and duration histogram for execute, redo, and undo
When a telemetry runtime is active, the system SHALL emit an internal telemetry span named `command <commandId>` with attributes `command.id` and `command.mode` (`execute`, `redo`, or `undo`), record the `om.command.duration` histogram in seconds with labels `command.id`, `command.mode`, and `outcome` (`ok` or `error`), and attach a bounded `error.type` attribute (`http_<status>`, `command_interceptor_error`, an allowlisted standard error name, or `unknown_error`) on the span only when a resolved `CommandBus.execute()` or `CommandBus.undo()` throws. When telemetry is disabled (no active runtime), the system SHALL execute commands with no span allocation and no metric emission.

### Scenario: Successful command execution
- WHEN telemetry is active and `CommandBus.execute('customers.people.create', options)` runs without `options.redoLogEntry` and succeeds
- THEN an internal span named `command customers.people.create` runs with attributes `{ 'command.id': 'customers.people.create', 'command.mode': 'execute' }` and `om.command.duration` is recorded in unit `'s'` with labels `{ 'command.id': 'customers.people.create', 'command.mode': 'execute', outcome: 'ok' }`

### Scenario: Redo execution
- WHEN telemetry is active and `CommandBus.execute(commandId, options)` runs with `options.redoLogEntry` set
- THEN the span and `om.command.duration` histogram use `command.mode = 'redo'`

### Scenario: Undo execution
- WHEN telemetry is active and `CommandBus.undo(undoToken, ctx)` resolves the action log and command handler and executes undo
- THEN an internal span named `command <log.commandId>` runs with `command.mode = 'undo'` and `om.command.duration` is recorded in unit `'s'` with `command.mode = 'undo'`

### Scenario: Registered non-undoable command in undo
- WHEN telemetry is active and `CommandBus.undo(undoToken, ctx)` resolves a registered command handler that has no undo support or `isUndoable === false`
- THEN an internal span named `command <log.commandId>` and an `om.command.duration` histogram point with `command.mode = 'undo'` and `outcome = 'error'` are emitted, and the `not undoable` error is rethrown unchanged

### Scenario: Throwing command preserves error and records error outcome
- WHEN telemetry is active and a resolved command handler, interceptor, or write guard throws an error (including `CrudHttpError` or `CommandInterceptorError`)
- THEN `om.command.duration` is recorded with `outcome = 'error'` and no `error.type` label, the span receives the bounded `error.type` attribute (`http_<status>`, `command_interceptor_error`, an allowlisted standard error name, or `unknown_error`), and the original error is rethrown unchanged

### Scenario: Telemetry disabled
- WHEN no telemetry runtime is registered
- THEN `CommandBus.execute()` and `CommandBus.undo()` run normally with no span created and no histogram recorded

Source: .ai/specs/2026-12-10-command-bus-telemetry.md

## Requirement: Cardinality guard for unresolved commands
The system SHALL NOT emit a `command <id>` span or an `om.command.duration` histogram sample carrying an unvalidated command ID when handler resolution or undo-token lookup fails.

### Scenario: Unknown command ID passed to execute
- WHEN `CommandBus.execute('unregistered.arbitrary.id', options)` fails in `resolveHandler()`
- THEN no span and no `om.command.duration` histogram point is emitted with `'unregistered.arbitrary.id'`

### Scenario: Expired or missing undo token in undo
- WHEN `CommandBus.undo(undoToken, ctx)` fails because `findByUndoToken()` returns `null` (or `resolveHandler(log.commandId)` throws)
- THEN no span and no `om.command.duration` histogram point is emitted

Source: .ai/specs/2026-12-10-command-bus-telemetry.md

## Requirement: Re-entrant nesting and deferred post-commit annotation
The system SHALL nest spans for re-entrant `CommandBus` calls under the active parent span while recording independent histogram points (with outer duration including awaited child commands), and SHALL mark spans with `command.post_commit = 'deferred'` while excluding deferred `runPostCommit()` work from span lifetime and `om.command.duration`.

### Scenario: Nested command invocation
- WHEN an outer command invokes an inner command via `CommandBus.execute()`
- THEN the inner span runs inside the outer span's active scope, both commands emit their own `om.command.duration` histogram points, and the outer duration includes the inner awaited execution

### Scenario: Ambient or joined atomic-replay deferred post-commit
- WHEN `execute()` or `undo()` defers `runPostCommit()` to `onTransactionLifetimeComplete`
- THEN the span receives attribute `command.post_commit = 'deferred'`, the span and `om.command.duration` finish when the `execute()`/`undo()` invocation settles, and subsequent deferred `runPostCommit()` execution is excluded from both

Source: .ai/specs/2026-12-10-command-bus-telemetry.md

## Requirement: Telemetry fault isolation
The system SHALL run each command exactly once and preserve its original result or rejection across telemetry failures. Log at most one warning per command ID per 30-second window for metric failures.

### Scenario: Histogram recording throws on a succeeding command
- WHEN `recordHistogram` throws during a successful command execution
- THEN the command resolves with its normal result and logs a warning without throwing

### Scenario: Histogram recording throws on a failing command
- WHEN a command handler throws an error and `recordHistogram` also throws in `finally`
- THEN the original command error is rethrown unchanged and the metric failure is logged without masking it

### Scenario: Metric failure warning throttling
- WHEN `recordHistogram` fails repeatedly for the same `commandId` within 30 seconds
- THEN only the first failure logs a warning; a different `commandId` logs independently, and a failure after 30 seconds logs again

### Scenario: Span attribute setter throws or is absent
- WHEN `span.setAttributes` throws (or is absent on an older/custom runtime span)
- THEN command return values and thrown command errors are unaffected

### Scenario: Span provider fails
- WHEN the provider throws before callback entry, or throws or rejects after callback entry during exception recording or teardown
- THEN the command runs once and its original successful result or rejection reaches the caller

Source: .ai/specs/2026-12-10-command-bus-telemetry.md
