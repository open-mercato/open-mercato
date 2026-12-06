# Execution plan — packed kernel boot covers the spec KEEP list

Refs #10144 (Phase 0 exit gate, part a) · Refs #9678 (modularization spec)

## Goal

Make `yarn test:create-app:kernel` boot every platform module the modularization spec keeps in
`@open-mercato/core` (plus the kernel's `events` and `search` peers), not just 12 modules.

## Scope

- `scripts/lib/packed-kernel-boot.ts` and a new import-free `scripts/lib/packed-kernel-modules.ts`
  holding the kernel module entries, the separately distributed business package names and the
  excluded core directories with reasons.
- `scripts/lib/standalone-preset-initialization.ts`: write the kernel `modules.ts` from the kernel
  entries instead of filtering the `empty` preset (which lacks most keep modules).
- Unit test `scripts/__tests__/packed-kernel-boot.test.ts` classifying every core module directory.

Keep list (spec "Keep in Core" + `payment_gateways`): api_docs, api_keys, attachments, audit_logs,
auth, configs, data_sync, design_system, dictionaries, directory, entities, feature_toggles, forms,
integrations, messages, notifications, payment_gateways, perspectives, progress, query_index, seeds,
translations, widgets.

Excluded: `widgets` (library directory, no module index), `ledger` and `assisted_selling`
(unassigned in the spec, pending a maintainer decision), `core` and `__tests__` (test helpers).

## Non-goals

- Stripping business sources from the packed core tarball (part b; needs the facade design).
- Changing the `empty` starter preset or the template `modules.ts`.

## Risks

- A keep module may fail to boot without business modules; treat as a Phase 0 finding.
- CI time grows with more modules; the step keeps its 30-minute timeout.

## Progress

PR: #11306

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Kernel module set

- [x] 1.1 Extract kernel module entries and extend them to the spec keep list — 4ee10c7788
- [x] 1.2 Add a unit test classifying every core module directory — 4ee10c7788

### Phase 2: Proof

- [x] 2.1 Run the packed kernel boot and record findings — local `yarn test:create-app:kernel` passed (Node 26), no keep module failed
