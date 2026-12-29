# Execution Plan: Fix `documents-multi-instance` CI runner and step gating

## Goal

Fix `documents-multi-instance` CI failures caused by `ubuntu-latest` hitting Docker Hub `429 Too Many Requests` when pulling `postgres:16` and post-checkout test steps running with `!cancelled()` even when `actions/checkout` was skipped.

## Scope

- `.github/workflows/ci.yml` (`documents-multi-instance` job)
- Targeted CI scope / workflow validation checks

### Non-goals

- Changing `docker-build` or other unrelated CI jobs
- Modifying application or package runtime code

## Implementation Plan

### Phase 1: Fix `documents-multi-instance` job

- Switch `documents-multi-instance` `runs-on` from `ubuntu-latest` to `blacksmith-4vcpu-ubuntu-2404` (matching `test` and all other integration jobs so Docker service pulls use the runner's registry/cache instead of unauthenticated Docker Hub).
- Gate the post-checkout test/check steps in `documents-multi-instance` on `steps.checkout.outcome == 'success'` (adding `id: checkout` to `Checkout repository`) so they never run against an empty workspace if service container setup or checkout fails.

## Risks

- Low: `documents-multi-instance` runs on the same `blacksmith-4vcpu-ubuntu-2404` runner already used by `test` (which also uses `services: redis:7-alpine`) and all other integration lanes.

## Progress
PR: #12920

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix `documents-multi-instance` job

- [x] 1.1 Switch documents-multi-instance runner to blacksmith-4vcpu-ubuntu-2404 and gate post-checkout steps — f6241ab7dcf
- [x] 1.2 Validate CI workflow and scope tests — f6241ab7dcf
