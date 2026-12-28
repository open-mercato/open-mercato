---
title: "Keep task-form client validation aligned with the canonical validator"
modules: ["workflows"]
areas: ["backend-ui", "testing"]
topics: ["validation-errors", "backward-compatibility", "portal"]
---

# Keep task-form client validation aligned with the canonical validator

**Context**: A portal error-message fix initially treated a required string as nonblank, although the canonical task validator deliberately checks presence only.

**Rule**: Improve missing-field feedback without silently adding `minLength`, trimming or value constraints that the canonical validator does not impose. Required presence excludes missing, undefined and null values; a supplied empty or whitespace string, zero or false retains the existing meaning unless an explicit schema changes it.

**Evidence**: PR #14415 portal regressions name an omitted required field, permit correction, and preserve POST submissions for supplied empty and whitespace strings. The latter two failed under the stricter client check and pass when it matches the canonical presence check.
