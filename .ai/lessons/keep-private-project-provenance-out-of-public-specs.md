---
title: "Keep private project provenance out of public specifications"
modules: ["platform"]
areas: ["spec-pr","ai-workflow"]
topics: ["specifications","privacy","public-documentation"]
---

# Keep private project provenance out of public specifications

**Context**: A public specification and its copied brief included the private project name and historical usage details behind a proposed workflow. The user requested a description of the mechanism without that attribution.

**Problem**: Copying discovery context into public design artifacts can disclose unnecessary project identity and operational history.

**Rule**: Describe the problem, required behavior and evidence limits without naming private source projects or copying their internal paths, counts or issue history unless publication of that attribution is explicitly requested. Apply the same check to copied briefs, PR text and exported artifacts. Preserve technical requirements; do not replace removed attribution with invented validation claims.

**Applies to**: Public specifications, attached briefs, PR descriptions/comments and exported design reports.
