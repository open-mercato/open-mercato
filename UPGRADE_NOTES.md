# Upgrade Notes

Open Mercato `0.5.0` was our first major upgrade ledger, and this repository tracks actionable, backward-incompatible, or operator-relevant changes for downstream module and app authors.

- **Public contract guarantees:** [`BACKWARD_COMPATIBILITY.md`](BACKWARD_COMPATIBILITY.md)
- **Compatibility change records:** [`upgrade-notes/compatibility-records/`](upgrade-notes/compatibility-records/0000-legacy-records.md)
- **Emergency security exception records:** [`upgrade-notes/security-exceptions/`](upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md)
- **User-facing release highlights:** [`CHANGELOG.md`](CHANGELOG.md)
- **Pending (unreleased) upgrade notes:** [`upgrade-notes/unreleased/`](upgrade-notes/unreleased/)

Companion AI skills (one per minor upgrade window) live in [`.ai/skills/om-auto-upgrade-<from>-to-<to>/SKILL.md`](.ai/skills/) and in `packages/create-app/agentic/shared/ai/skills/` to mechanically migrate downstream codebases.

---

## Adding Upgrade Notes in a PR

Do **not** edit `UPGRADE_NOTES.md` directly in feature or bugfix PRs (CI rejects direct edits outside release PRs), and do **not** append dated entries or manual index lines to `BACKWARD_COMPATIBILITY.md`. Instead:

1. **Upgrade note:** create a new file `upgrade-notes/unreleased/{YYYY-MM-DD}-{kebab-case-slug}.md` with optional YAML frontmatter (`pr`, `spec`) and a `## <Title> (#PR)` heading.
2. **Compatibility change record:** create a permanent file `upgrade-notes/compatibility-records/{YYYY-MM-DD}-{kebab-case-slug}.md` with a `## <Title> (<YYYY-MM-DD>)` heading (no index line in `BACKWARD_COMPATIBILITY.md` is needed; state lasting contract rules directly in the numbered categories of `BACKWARD_COMPATIBILITY.md` only when a public contract category itself changes).
3. **Emergency Security Exception record:** create a permanent file `upgrade-notes/security-exceptions/{YYYY-MM-DD}-{kebab-case-slug}.md` with YAML frontmatter (`surface`, `classification`, and optional `pr`, `waiver_by`, `spec`) and a `## <Title> (<YYYY-MM-DD>)` heading.

During minor release preparation (`om-auto-update-changelog`), fragments in `upgrade-notes/unreleased/` are compiled into `upgrade-notes/versions/<from>-to-<version>.md` and deleted.

### Fragment Template

```markdown
---
pr: 12345
spec: .ai/specs/2026-12-08-example.md
---

## Short descriptive title (#12345)

No database migration.

- What changed for downstream module authors or operators.
- Required migration steps or rollback SQL if applicable.
```

---

## Released Upgrade Windows

| Window | Release Date | Notes | Companion Skill |
| --- | --- | --- | --- |
| `0.10.0 → 0.11.0` | `unreleased` | [0.10.0-to-0.11.0.md](upgrade-notes/versions/0.10.0-to-0.11.0.md) | [`om-auto-upgrade-0.10.0-to-0.11.0`](.ai/skills/om-auto-upgrade-0.10.0-to-0.11.0/SKILL.md) |
| `0.9.0 → 0.10.0` | `2026-11-23` | [0.9.0-to-0.10.0.md](upgrade-notes/versions/0.9.0-to-0.10.0.md) | [`om-auto-upgrade-0.9.0-to-0.10.0`](.ai/skills/om-auto-upgrade-0.9.0-to-0.10.0/SKILL.md) |
| `0.8.0 → 0.9.0` | `2026-10-09` | [0.8.0-to-0.9.0.md](upgrade-notes/versions/0.8.0-to-0.9.0.md) | [`om-auto-upgrade-0.8.0-to-0.9.0`](.ai/skills/om-auto-upgrade-0.8.0-to-0.9.0/SKILL.md) |
| `0.7.0 → 0.8.0` | `2026-09-18` | [0.7.0-to-0.8.0.md](upgrade-notes/versions/0.7.0-to-0.8.0.md) | [`om-auto-upgrade-0.7.0-to-0.8.0`](.ai/skills/om-auto-upgrade-0.7.0-to-0.8.0/SKILL.md) |
| `0.6.7 → 0.7.0` | `2026-08-26` | [0.6.7-to-0.7.0.md](upgrade-notes/versions/0.6.7-to-0.7.0.md) | [`om-auto-upgrade-0.6.7-to-0.7.0`](.ai/skills/om-auto-upgrade-0.6.7-to-0.7.0/SKILL.md) |
| `0.6.6 → 0.6.7` | `2026-08-05` | [0.6.6-to-0.6.7.md](upgrade-notes/versions/0.6.6-to-0.6.7.md) | [`om-auto-upgrade-0.6.6-to-0.6.7`](.ai/skills/om-auto-upgrade-0.6.6-to-0.6.7/SKILL.md) |
| `0.6.5 → 0.6.6` | `2026-07-17` | [0.6.5-to-0.6.6.md](upgrade-notes/versions/0.6.5-to-0.6.6.md) | — |
| `0.6.3 → 0.6.4` | `2026-06-08` | [0.6.3-to-0.6.4.md](upgrade-notes/versions/0.6.3-to-0.6.4.md) | — |
| `0.6.1 → 0.6.2` | `2026-05-19` | [0.6.1-to-0.6.2.md](upgrade-notes/versions/0.6.1-to-0.6.2.md) | — |
| `0.6.0 → 0.6.1` | `2026-05-13` | [0.6.0-to-0.6.1.md](upgrade-notes/versions/0.6.0-to-0.6.1.md) | — |
| `0.5.0 → 0.6.0` | `2026-05-06` | [0.5.0-to-0.6.0.md](upgrade-notes/versions/0.5.0-to-0.6.0.md) | — |
| `0.4.10 → 0.5.0` | `2026-04-21` | [0.4.10-to-0.5.0.md](upgrade-notes/versions/0.4.10-to-0.5.0.md) | [`om-auto-upgrade-0.4.10-to-0.5.0`](.ai/skills/om-auto-upgrade-0.4.10-to-0.5.0/SKILL.md) |
