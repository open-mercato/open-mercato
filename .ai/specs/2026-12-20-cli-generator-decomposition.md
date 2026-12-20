# CLI and module-registry decomposition

Follow-up for [#3623](https://github.com/open-mercato/open-mercato/issues/3623).

## Problem

`mercato.run()` still handles app initialization, argument aliases, built-in command registration and command dispatch in one scope. The registry builders interleave module discovery outputs, route processing, imports and AST emission. The entity maintenance commands combine preparation, scope selection and execution. Small edits in these sections are difficult to review because their ordering is significant.

## Scope

- Give initialization, built-in deploy registration and command alias normalization private entry points. Keep environment bootstrap and help handling ahead of dispatch. The existing Railway deploy implementation continues to own deployment behavior.
- Split metadata expression resolution by expression kind. Extract per-module registry sections that can retain their existing inputs, import targets and write order. Keep the existing AST writers and discovery model.
- Separate command preparation and the existing read-only check mode from entity maintenance execution. Reuse existing scope and query rules. Preserve the differences between seeding, rotation and decryption where their existing flags or safeguards differ.

## Compatibility

CLI commands, flag aliases, exit codes, help and diagnostics, guards, database operations, import ordinals, and generated file paths and bytes are acceptance criteria. The changes are private to the three source areas. Exercise writes through test fixtures and mocks. The repository's patch policy excludes this refactor from release backports.

## Implementation plan

1. Characterize CLI command selection and side-effect-free help. Move the initialization and deploy registration bodies and simplify alias selection behind the current CLI entry point.
2. Extract metadata expression handlers and the distinct per-module registry sections. Verify main and app registry output against the same fixtures, including route collision and import order.
3. Extract CLI maintenance preparation and the read-only decryption check while preserving scope selection, guards and error order. Run the existing maintenance fixtures against the updated commands.
4. Check focused package builds, generation parity, the production entry-point tests and the finished diff on the implementation PR.

## Validation

| Area | Acceptance evidence |
| --- | --- |
| CLI routing | Exercise colon and spaced aliases through `run()`. Confirm equivalent arguments and status. Retain the initialization, production guard and help coverage in `mercato.test.ts`. |
| Registry generation | Run metadata extraction, registry variant parity, routing and incremental output tests. Compare emitted registry files generated from matching fixtures before and after the extraction. |
| Maintenance | Run the rotate and decrypt command suites, including check-only, scope selection, guard errors, dry runs and write assertions with synthetic data. |
