# Upgrade Notes Fragments and Version Archive

Extends: .ai/specs/2026-08-01-release-upgrade-companion-automation.md

## 📝 TLDR

Replace direct per-PR edits to the root `UPGRADE_NOTES.md` with per-PR fragment files that are assembled at release time into versioned upgrade notes and archived per minor release. This eliminates merge conflicts on `UPGRADE_NOTES.md` across parallel PRs, shrinks the active root file from ~853 KB to a few KB, and preserves the release-companion contract (`om-auto-update-changelog`, `scripts/release-line.mts`, and `om-auto-upgrade-<from>-to-<to>`).

## Open Questions

- **Q1 (Directory & file layout):** Where should unreleased fragments and archived per-version files live — `upgrade-notes/unreleased/*.md` + `upgrade-notes/versions/<from>-to-<to>.md` with a lightweight root `UPGRADE_NOTES.md` index (Recommended), or `.ai/upgrade-notes/unreleased/*.md` with `UPGRADE_NOTES.md` holding only the current release window?
- **Q2 (Migration of current unreleased entries):** Should the ~1,840 lines currently sitting above `0.9.0 → 0.10.0` in `UPGRADE_NOTES.md` stay as a single bootstrap window until the next minor release (Recommended), or be split into individual fragment files immediately?
- **Q3 (`## Compatibility change records` at the bottom of `UPGRADE_NOTES.md`):** Should new compatibility change records added by PRs also use the fragment mechanism and be compiled at release (Recommended), or stay out of scope for this spec and be addressed alongside `BACKWARD_COMPATIBILITY.md` later?
- **Q4 (CI enforcement):** Should a CI check reject direct PR edits to `UPGRADE_NOTES.md` outside release PRs (Recommended), or rely only on `AGENTS.md` / review checklist guidance?

## 📝 Problem Statement

- **High merge-conflict rate:** Over the last 60 days, `UPGRADE_NOTES.md` was modified in 236 of 1,805 commits (~13.1%, ~4 commits/day), almost always inserting at the top of the file (lines 2–3) or at the bottom (`## Compatibility change records`). Parallel PRs and agent runs routinely conflict on it.
- **Unbounded file growth:** `UPGRADE_NOTES.md` has grown to 8,537 lines (~853 KB), with 1,840 unreleased lines added in ~2 weeks since `0.9.0 → 0.10.0 (2026-11-23)`. Reading or editing the whole file wastes agent context and obscures recent changes under historical releases.
- **Downstream coupling:** Existing release automation ([`scripts/release-line.mts`](scripts/release-line.mts), [`.ai/skills/om-auto-update-changelog/SKILL.md`](.ai/skills/om-auto-update-changelog/SKILL.md)) and standalone-harness checks rely on a single `## <from> → <to> (...)` section in `UPGRADE_NOTES.md`.

## 📝 Proposed Solution

1. **Per-PR fragments:** Feature and fix PRs write a small markdown fragment (named `{YYYY-MM-DD}-{kebab-slug}.md`) in the `unreleased/` directory instead of editing `UPGRADE_NOTES.md`.
2. **Release-time assembly:** During release preparation (`om-auto-update-changelog` and `scripts/release-line.mts`), unreleased fragments are collected, grouped/ordered, compiled into the target minor version's upgrade notes, used to generate `om-auto-upgrade-<from>-to-<to>`, and deleted.
3. **Version archiving:** Historical release windows (`0.4.10` through `0.9.0`, and future minor releases once shipped) live in per-version archive files linked from a compact root `UPGRADE_NOTES.md`.
