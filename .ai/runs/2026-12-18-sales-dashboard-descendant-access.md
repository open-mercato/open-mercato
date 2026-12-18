# Sales dashboard descendant access correction

Status: complete

## Goal

Enforce the Sales widget factory's internal invariant that every concrete resolved organization is canonically authorized, including singleton and expanded arrays. Preserve the current public API's exact organization selection and broad All-organizations behavior. Native execution did not establish the public explicit-parent disclosure originally inferred from the source reproduction.

## Scope

Base: fresh main `4139028d1fbd3404244d08530f03b4db39b54b1b`. Harden `resolveContext` in the shared Sales widget factory; add both-handler canonical RBAC regressions and native parent/child direct-ACL boundary coverage. This responds to the internal raw-scope B1 reproduction from completed independent round three on merged #12984 (reviewer run `21eccb07`); its public reachability extrapolation was not established through the real widget scope adapter. Preserve its authorship and earlier R1/R2/R3 attributions; this new PR does not replay those changes.

Non-goals: record locks, providers, notifications, permissions/schema/public contracts, production dependencies, governance, original PR or release-branch edits. No merge or waiver.

## Implementation plan

### Phase 1: Qualify and correct

1.1 Commit this plan and open an early draft after current-main, ownership and duplicate checks.

1.2 Reproduce both handlers using real RBAC and organization resolution; retain explicit denial, singleton, empty/null, cache and provider boundaries. Independently narrow every nonempty concrete resolved scope after explicit validation.

### Phase 2: Prove and publish

2.1 Explore real API fixtures in an owned native environment, add parent/child direct-ACL regressions for both widgets, and run three new headless API rounds with exact source-head raw evidence. Normal supported 12 GiB native build/type/encryption gates remain enabled.

2.2 Obtain an authoritative independent source review of this new fix, disposition findings, read current-head GitHub checks without duplicating pending full gates, and publish the bounded outcome.

2.3 Stop only owned resources, finish parent evidence and release only this run's claim last. Parent retains outstanding CI/readiness work.

## Risks and compatibility

Live qualification: the current widget scope adapter reduces explicit selections to the exact selected organization. The raw organization resolver expands parent/child, but the factory unit injects that raw scope past the adapter. A public explicit-parent disclosure was NOT reproduced. Keep the factory correction as defense in depth; native coverage preserves exact selection and uses All organizations for the broader positive/cache control. The first native attempt failed two incorrect broad-control assertions; retain its raw evidence. Explicit fixture document numbers must differ across organizations.

No contract surface changes: denied descendant reads violate the existing feature contract. Preserve unauthorized explicit-parent rejection, empty-array row denial, null/global scope, tenant/deleted/date predicates, narrowed cache key and optional row hooks. Do not extend the earlier human record-lock exception to this fix. Pending CI or native failures remain explicit blockers, never successful evidence.

## Progress

PR: #13119

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Qualify and correct

- [x] 1.1 Commit plan and open early draft — 461e45ee49; PR #13119
- [x] 1.2 Regress and correct both widget handlers — 09935f5bbf; red 6 failures / green 36 passes

### Phase 2: Prove and publish

- [x] 2.1 Run three actual native API rounds — 40156b6231; three consecutive 5/5, zero retries/skips/flakes; 16.010s / 15.622s / 15.702s; compiled 62s, TypeScript 115s, app build 184s. Earlier failed fixtures and zero-test freshness refusal remain separately attributed.
- [x] 2.2 Review new fix and publish current evidence — independent source review at 297951f374; automated COMMENT review6410736711 and verification comment7840918618. Hosted full CI remains a merge gate owned by the parent follow-up.
- [x] 2.3 Clean resources and release own claim — owned processes, PG containers/volumes and Redis verified absent. The claim is retained during final publication and released as the last tracker transaction; claim comment7839661112 and the exact-SHA lock readback are the authoritative terminal record.
