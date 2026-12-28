---
pr: 9581
spec: .ai/specs/enterprise/agent-orchestrator/next/2026-07-19-agent-eval-workbench-and-gate.md
---

## Agent evaluation regex safety (#9160)

**Assertion authors and API clients:** regex assertions now use the existing
RE2-compatible linear matcher. Single-digit backreferences such as `\1`,
lookaround and JavaScript `\uNNNN` escapes produce a skipped `invalid_config`
verdict. A multidigit backreference such as `\10` can compile as an octal
character and produce a different verdict. Rewrite backreferences, use RE2
escapes such as `\x{2028}` for Unicode literals, and preview both passing and
failing examples. Creation, config-changing updates and preview reject raw regex
patterns longer than 500 UTF-16 code units with HTTP 422. Scoring skips oversized
stored patterns. Unrelated edits to legacy assertions can still be saved.
Case-insensitive mode keeps the full 500-unit budget.

RE2 character classes and case folding differ from JavaScript: `\s` excludes a
non-breaking space, `.` matches a carriage return, and case-insensitive `\w` can
match the Kelvin sign. Use explicit classes when the distinction matters (for
example, `[ \t\r\n\f\v\x{00A0}]` to include a non-breaking space,
`[^\r\n\x{2028}\x{2029}]` to exclude JavaScript line terminators, or an
explicit case-sensitive alphabet instead of Unicode case folding).

**Operators:** inventory enabled regex assertions, including gate-severity and
case-level overrides, before deploying. Preview the inventory on representative
and negative outputs using the new matcher, repair incompatible patterns through
the scoped assertion UI/API, and rerun affected evaluation suites. Selected output
longer than 10,000 UTF-16 code units now skips with `evidence.reason` set to
`invalid_config` and `evidence.detail.reason` set to `input_too_long`. Select a
smaller output `path`. A tool glob matches no candidate if its escaped and anchored
pattern exceeds 500 code units, or if the candidate exceeds 10,000. This can
make a maximum-count assertion pass with zero matches. Shorten the glob or use
an exact tool name where the scorer supports one.

Skipped gates are excluded from online and replay aggregation. A formerly failing
assertion can therefore stop blocking a mixed set of gates; a successful aggregate
is not proof that every old safety gate was evaluated. Keep downstream release or
action approvals on hold until every required gate has been migrated and produces
an evaluated verdict. Existing result rows remain historical evidence and are not
rewritten. Restart request processes and workers together so preview and stored
assertions use the same engine; no database migration is required. Rolling back
restores the vulnerable backtracking path, so do not use rollback or a compatibility
flag as a migration strategy.

The removed synchronous backtracking behavior is itself the shared-process denial
of service vulnerability. A bridge retaining that branch would leave it reachable.
This narrow security change requires a named human maintainer's dated approval of
the emergency waiver of compatibility steps 1–3 before merge; no approval is
recorded by this automation. [Specification and migration](../../.ai/specs/enterprise/agent-orchestrator/next/2026-07-19-agent-eval-workbench-and-gate.md#migration--backward-compatibility).
