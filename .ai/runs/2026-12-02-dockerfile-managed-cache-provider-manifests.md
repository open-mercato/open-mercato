# Dockerfile: copy managed cache provider manifests

## Goal

Make `docker build` of the root `Dockerfile` pass `yarn install --immutable` again on `main`.

## Scope

Commit `ab15404fdf` (#10529) added four workspaces (`cache-provider-aws-elasticache`, `cache-provider-azure-managed-redis`, `cache-provider-google-memorystore`, `cache-provider-managed-kit`) but no `COPY packages/<name>/package.json` lines for them. The builder and dev-build stages run `yarn install --immutable` with only the copied manifests, so Yarn drops their lockfile entries and fails with YN0028. The guard test `scripts/__tests__/dockerfile-runtime-copy.test.mjs` already fails on `main` for the same reason.

Change: add the four manifest COPY lines to the builder, dev-build and runner stages of `Dockerfile`, in alphabetical order.

Non-goals: CI workflow changes (why CI did not run on #10529), other Dockerfiles, the create-app template Dockerfile.

## Implementation Plan

### Phase 1: Dockerfile

- 1.1 Add the four manifest COPY lines to the builder, dev-build and runner stages.

## Risks

None of the four is a dependency of `@open-mercato/app`, so the production `yarn workspaces focus` result should not change; the manifests are needed only for lockfile resolution.

## Progress

PR: #11544

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Dockerfile

- [x] 1.1 Add the four manifest COPY lines to the builder, dev-build and runner stages — ab223f6022
