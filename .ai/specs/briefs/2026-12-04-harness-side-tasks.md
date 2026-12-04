# Preserve harness discoveries and turn approved batches into upstream issues

- Date: 2026-12-04
- Category: feature
- Priority signal: medium — useful discoveries are lost between focused development sessions.
- Risk signal: medium — includes private standalone-app evidence and externally published issues.
- Routing: Next: om-auto-write-spec "Adapt SDRC side-task capture and sweep to the core and create-mercato-app harnesses — brief: .ai/specs/briefs/2026-12-04-harness-side-tasks.md"

## Problem

The user loses valuable discoveries made while agents work on other tasks. They have successfully used SDRC's lightweight side-task capture and later sweep and explicitly want that working technique adapted, rather than replaced with a generalized task-management system. The target is both the Open Mercato repository development harness and the harness shipped by create-mercato-app; this is not a business-module or agent-orchestrator feature.

SDRC inspection found 279 JSONL records dated May–November 2026 and 10 records carrying status annotations. Its actual usage includes combining repeated observations into one root-cause fix, recognizing already-fixed issues and false alarms, and recording upstream issue references after diagnosis and sanitization. Queue annotations describe reports to open-mercato/open-mercato issues #5377 and #5380, including a later correction to the initially inferred platform version. These are queue-recorded outcomes, not an independent audit of those issues. The user's direct experience is that the mechanism worked.

## Agreed direction

Adapt the SDRC flow closely:

1. When an agent notices an issue or opportunity outside the current task, append a small observation record and continue the main task without interrupting the user. Preserve context, observation, one suggested next step, blocking flag, timestamp, and session provenance where available. SDRC's fields are `ts`, `main_task`, `observation`, `suggested_action`, `blocking`, and `session_id`.
2. Keep the queue as a lightweight JSONL buffer. Required work and bugs introduced by the active task remain in scope; genuine blockers are surfaced rather than silently deferred.
3. An explicitly invoked `om-sweep-side-tasks` prepares a batch of concrete proposed bugs/features for the upstream `open-mercato/open-mercato` repository. Verify evidence, current relevance, existing issues, and framework versus application-specific ownership. An uncertain origin calls for investigation, not automatic rejection.
4. Present the actual proposed issue contents and destination for the user's selection and approval. Publish only the approved batch, then record issue links in the queue. Approval to file an issue does not authorize implementation, a spec PR, or unrelated tracker changes.
5. Preserve the same semantics in the repository and scaffolded standalone harnesses. The baseline must work without Cezar and must not require a particular coding-agent runner.

### Context isolation — explicit user requirement

The queue is storage, not ambient agent knowledge. Never load its contents into ordinary task context: no startup reads, automatic imports, memory injection, routine repository-search results, or copying queue history into handoffs. Root guidance contains only the short capture rule and sweep entry point.

Capture appends one new record without reading or echoing the existing queue; deduplication happens during sweep, not by loading history before every append. Any helper output is a small acknowledgment, not queue contents.

Only an explicitly invoked sweep may bring selected observations into model context. Do not copy SDRC's sweep instruction to read every line into context: a tool may stream/filter the file outside model context, but returns only bounded batches with bounded text size and a continuation mechanism. Additional records are retrieved on demand; omissions must be explicit, not silent truncation. Define concrete batch/output limits in the spec so context consumption stays bounded as the queue grows. Apply this boundary in both harnesses and cover broad-search/context-assembly paths, not just deliberate file reads.

Do not redesign SDRC's proven capture mechanism into a task-management platform. Final-report-only capture was considered but does not provide the durable retrieval the user needs. Immediate automatic issue creation was rejected by the user's explicit choice of batch approval. Doing nothing retains the loss of discoveries.

## Resolved unknowns

| Question | Answer (from the conversation) |
|----------|--------------------------------|
| Primary problem? | Losing valuable discoveries; preventing task diversion supports that objective. |
| Reference behavior? | Reuse the SDRC mechanism that the user reports has worked in practice. |
| Which harnesses? | Open Mercato repository/core development harness and create-mercato-app standalone harness. |
| Destination? | Bugs or features in upstream Open Mercato, including findings originating in standalone apps. |
| Publication authority? | Batch publication only after the user approves the concrete proposals. |
| Minimal flow? | Capture to JSONL, later sweep/verification, approval, issue creation, recorded issue links. |
| Can the queue enter ordinary task context? | No. The user explicitly requires context isolation to prevent queue growth from polluting context; capture must not read history, and sweep retrieves bounded selections only. |
| Next step? | User approved this brief for a design-only specification via om-auto-write-spec; implementation is not authorized by this brainstorm. |

## Non-goals

- A new task-management UI, scheduler, agent dispatcher, or business module.
- Automatic publication before approval, or automatic execution of queued suggestions.
- Replacing the tracker, existing lesson system, or task handoff files.
- Publishing application-private data, customer information, credentials, or raw session transcripts.
- Copying SDRC's CRM-specific policies or personal tools into the portable harness.
- Requiring a new service, Cezar installation, or a specific model/provider.

## Specification decisions still to make

These are implementation details to resolve in the spec, not user decisions already made:

- Choose the smallest storage convention that preserves discoveries across ephemeral worktree removal, supports ordinary standalone repositories, and handles concurrent appends. Avoid adding infrastructure unless necessary.
- Define minimal resolution/publication annotations using SDRC's actual append-based practice as the starting point. Its written sweep is read-only and hides entries older than 30 days, while actual queue entries also record resolutions and superseding observations. Decide the appropriate age/view policy explicitly rather than copying the cutoff accidentally.
- Define grouping/deduplication, draft selection, exact-content approval, and reconciliation after an ambiguous publication response so a retry does not create duplicates. Preserve drafts when tracker access is unavailable.
- Capture only the minimum non-sensitive evidence from the outset; verify publishable content again at sweep time. Standalone reports should identify relevant framework/package versions and reproduce the framework problem without private app data.
- Reuse existing tracker operations and issue-preparation conventions where appropriate. Check the `om-prepare-issue` contract: its normal feature flow may author a spec, which must not be implicitly triggered by an approval to file these issues. Do not silently change shared pipeline policy.
- Resolve the reusable skill's source owner and installation/emission paths so the two harnesses do not drift. Keep root instructions short and route details to the skill.

## Affected areas

- Repository root agent guidance and the relevant shared/repository-local skill installation paths.
- `packages/create-app/agentic/shared/AGENTS.md.template` and portable skill assets under `packages/create-app/agentic/shared/ai/skills/`, subject to generator/installer discovery.
- Existing standalone knowledge governance: `.ai/specs/2026-08-01-standalone-harness-knowledge-governance.md` and `packages/create-app/agentic/shared/ai/skills/om-evolve-harness/SKILL.md`.
- SDRC source references inspected locally: `CLAUDE.md` section "Side-task discipline", `local-only/queue/README.md`, `.claude/skills/sweep-side-tasks/SKILL.md`, and the actual queue. This brief contains the required semantics; downstream work must not depend on access to that private project or copy its records.

## Validation direction

Use the existing harness evaluation/governance workflow with focused semantic cases, not prose-only checks. Demonstrate that an unrelated finding is retained without derailing the task; an in-scope fix is not deferred; a later sweep recovers the finding; worktree cleanup does not lose it; repeated observations can become one proposal; private evidence is excluded; nothing is published before approval; only selected drafts are published; and retries reconcile an already-created issue. Exercise both repository and emitted standalone flows. Use controlled tracker fixtures for publication checks, not unsolicited real upstream issues.

Add a large-queue regression with distinctive sentinel content: ordinary task startup, routine searches, handoffs, and capture must not expose existing queue records to the model. Appending must preserve existing records without returning them. An explicit sweep must respect the defined record and text-output bounds, including an oversized individual record, while supporting retrieval of subsequent batches. Verify tool traces/context outputs, not merely the existence of a written instruction.

Keep the first experiment small: replay representative capture/sweep sessions and inspect retention, useful issue drafts, and triage effort. The premise comes from demonstrated SDRC use, not a need to build a separate evaluation platform.

## Review outcome

A fresh-context brainstorm challenger found no critical routing blockers. Its relevant cautions are included above: preserve the narrow workflow, treat ownership uncertainty honestly, bind approval to actual drafts, prevent duplicate publication on retry, minimize captured private data, and avoid implicit spec/implementation work during issue filing.
