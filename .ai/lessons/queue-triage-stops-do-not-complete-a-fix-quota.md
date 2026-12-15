---
title: "Queue triage stops do not complete a fix quota"
modules: ["platform"]
areas: ["ai-workflow"]
topics: ["autofix", "completion", "baseline-freshness", "approval", "dependent-tests", "feature-routing"]
---

# Queue triage stops do not complete a fix quota

When a task asks for a number of fixes from an eligible queue, a missing implementation, existing fix PR, or unconfirmed defect only disqualifies that candidate. Continue selecting eligible replacements until the requested fixes are delivered or the eligible queue is exhausted. Respect active claims and keep the stop evidence; do not count a clean triage stop as a delivered fix. Check that candidate source exists on the assigned branch before spending a bounded worker slot.

Classify each remaining request before applying a bug-confirmation gate. A supplemental measurement or test capability can be eligible feature-route work even when its ticket explicitly disclaims a correctness defect. In #12231, the missing before/after SQL evidence was wrongly excluded as “no source defect”; independent review identified the feature route. Check readiness, ownership and existing delivery for the requested capability rather than requiring every eligible ticket to report broken production behavior.

For a single-PR repair, an optional architecture alternative must not be reported as completed conflict resolution or as waiting on another actor. Complete independent authorized fixes, name the exact decision that remains, and state plainly which conflicts are still unresolved. Once the author approves the choice, resume the prepared work without requesting approval again.

Before concluding that no eligible defects remain, fetch the configured base again and recheck absence decisions against its current revision. Feature PRs can land while investigation or review is queued; a report that was absent at the first snapshot can become a concrete main-branch defect before the run finishes. Record the inspected SHA and refresh changed paths rather than treating an earlier inventory as current evidence.

A test follow-up whose source fix is still open has an implementation dependency. When continuation is authorized and the original source PR is unclaimed and owned by the automation, complete the requested regressions on that PR with the normal claim, issue linkage, validation, and independent review. Preserve foreign claims and the required negative cases; do not copy the source fix into a duplicate PR or weaken tests to make an independent main-branch change pass.
