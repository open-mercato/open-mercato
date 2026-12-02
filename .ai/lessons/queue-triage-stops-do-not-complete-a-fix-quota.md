---
title: "Queue triage stops do not complete a fix quota"
modules: ["platform"]
areas: ["ai-workflow"]
topics: ["autofix", "triage", "completion", "source-verification", "branch-replacements"]
---

# Queue triage stops do not complete a fix quota

When a task asks for a number of fixes from an eligible queue, a missing implementation, existing fix PR, or unconfirmed defect only disqualifies that candidate. Continue selecting eligible replacements until the requested fixes are delivered or the eligible queue is exhausted. Respect active claims and keep the stop evidence; do not count a clean triage stop as a delivered fix. Check that candidate source exists on the assigned branch before spending a bounded worker slot.

A closed original PR does not establish that its implementation is absent: inspect the final revision's real call sites and follow replacement PRs. Refresh absence conclusions after updating the base. Services PR #9092 closed, but replacement #11375 shipped the form while #11220 and #11222 still described its source. Existing fixes in upstream #11430 and external TH-EY/open-mercato-contrib#10 justify avoiding duplicate work; they do not prove the defects shipped fixed. Record each fix's repository and target branch, and report an unmet fix quota explicitly.
