# CLI and module-registry decomposition

Source doc: .ai/specs/2026-12-20-cli-generator-decomposition.md

Issue: #3623

## Goal

Reduce the scope of CLI dispatch, registry generation and entity maintenance functions while preserving CLI behavior and generated output.

## Scope

Work in the CLI entry point, module registry generator, entity maintenance commands and their focused regression tests. Existing release behavior, deployment operations and maintenance safeguards remain part of the compatibility criteria. The initial local baseline is 184 CLI, 103 maintenance and 48 generator cases.

## Implementation plan

- Extract private CLI command routing, initialization and built-in registration.
- Split metadata resolution and the registry builders by concern. Compare generated files against the unchanged baseline.
- Extract entity maintenance preparation and the existing read-only check. Preserve all guard order and execution inputs.
- Run tests through the public entry points, check generator parity, and request current-head review.

## Risks

CLI environment setup order, option normalization, generated import IDs and maintenance guard ordering are sensitive to rearrangement. Keep each change small enough to verify through the existing fixtures and the new characterization cases.

## Progress

PR: #13436

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: CLI dispatch

- [x] 1.1 Characterize aliases and extract CLI registration and initialization — a8d12657cb

### Phase 2: Module registry

- [x] 2.1 Extract metadata and module registry processing — 35767075ba

### Phase 3: Entity maintenance

- [x] 3.1 Extract maintenance preparation and the read-only check — 68eb097e60

### Phase 4: Verification

- [ ] 4.1 Verify changed entry points and current-head review
