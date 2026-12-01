# Update the Engine.IO resolution

## Goal

Move the Engine.IO dependency used through React Email and Socket.IO to a patched release for Dependabot alert 563 (GHSA-v775-f652-7rv6).

## Scope

Update the existing root resolution and regenerate `yarn.lock` with the pinned Yarn release and the five-day age gate. Keep the parent dependency, CI configuration, and application code outside this change.

## Implementation Plan

### Phase 1: Patch the dependency

1.1 Resolve and verify the patched dependency. Confirm the parent range, compare the before and after Yarn graphs, and verify the installed version through the parent chain.

### Phase 2: Verify the change

2.1 Run the configured validation gate and obtain independent review. Check dependency resolution policy and exercise the Socket.IO dependency path.

## Risks

Engine.IO is transitive through React Email tooling. Check that the selected patch satisfies Socket.IO's current range and that the lockfile diff stays focused.

## Progress

PR: #11392

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Patch the dependency

- [x] 1.1 Resolve and verify the patched dependency — ac733234a90187bc8cd67d8f127ce331a61d2d2a

### Phase 2: Verify the change

- [ ] 2.1 Run the configured validation gate and obtain independent review
