---
title: "Queue triage stops do not complete a fix quota"
modules: ["platform"]
areas: ["ai-workflow"]
topics: ["autofix", "triage", "completion", "baseline-freshness"]
---

# Queue triage stops do not complete a fix quota

When a task asks for a number of fixes from an eligible queue, a missing implementation, existing fix PR, or unconfirmed defect only disqualifies that candidate. Continue selecting eligible replacements until the requested fixes are delivered or the eligible queue is exhausted. Respect active claims and keep the stop evidence; do not count a clean triage stop as a delivered fix. Check that candidate source exists on the assigned branch before spending a bounded worker slot.

Before concluding that no eligible defects remain, fetch the configured base again and recheck absence decisions against its current revision. Feature PRs can land while investigation or review is queued; a report that was absent at the first snapshot can become a concrete main-branch defect before the run finishes. Record the inspected SHA and refresh changed paths rather than treating an earlier inventory as current evidence.
