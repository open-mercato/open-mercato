---
title: "Opt into local 403 handling before formatting API refusals"
modules: ["workflows", "ui"]
areas: ["backend-ui", "testing"]
topics: ["validation-errors", "authenticated-api", "browser-regressions"]
---

# Opt into local 403 handling before formatting API refusals

**Context**: Studio's pure formatter correctly translated an execution-author refusal, but real browser QA still showed the generic catch message because shared `apiFetch` throws `ForbiddenError` before `apiCall` returns a 403 body.

**Rule**: When a page owns the handling of an expected domain-level 403, use the established per-call `x-om-forbidden-redirect: 0` header so its result branch can inspect the safe code and translate the message. Keep server authorization, 401 handling and scoped/optimistic-lock headers intact. A pure formatter test does not verify this transport boundary; cover the actual browser write and its user-visible refusal.

**Evidence**: PR #14415 production Chromium returned `WORKFLOW_EXECUTION_AUTHOR_REQUIRED` while flashing only Failed to save. The execution-authority browser regression checks the localized explanation, the full unchanged published definition and the retained private draft.
