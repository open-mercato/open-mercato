# Update websocket-driver for Dependabot alert 616

## Goal

Resolve the vulnerable `websocket-driver` copies in the root Yarn graph for Dependabot alert 616 (`GHSA-j7r2-xppq-m353`).

## Scope

Update the existing root security resolution and regenerate `yarn.lock` with pinned Yarn. Check the `faye-websocket` and `sockjs` dependency paths. PR #11532 already covers other dependency groups but still resolves `websocket-driver` to `0.8.1`.

## Non-goals

Other alert groups, production application code, CI settings, and Yarn’s five-day package-age gate.

## Implementation Plan

### Phase 1: Dependency remediation

1.1 Resolve both installed paths to the eligible patched release and verify ordinary WebSocket traffic.

### Phase 2: Verification

2.1 Verify immutable install, dependency checks, and the ordered local validation gate.

2.2 Record independent review and PR verification evidence.

## Risks

The newest `sockjs` version still declares `websocket-driver` `^0.7.4`. Its development-server path needs a compatibility check with `0.8.2`. The registry published `0.8.2` at 2026-11-28 17:13:32 UTC, so the existing age gate applies until 2026-12-03 17:13:32 UTC.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Dependency remediation

- [ ] 1.1 Resolve both installed paths to the eligible patched release and verify ordinary WebSocket traffic.

### Phase 2: Verification

- [ ] 2.1 Verify immutable install, dependency checks, and the ordered local validation gate.
- [ ] 2.2 Record independent review and PR verification evidence.
