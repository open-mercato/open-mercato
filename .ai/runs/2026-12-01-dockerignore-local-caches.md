# Keep local caches and agent workspaces out of the Docker build context

## Goal

Stop `docker build` from sending local caches and agent workspaces with the build context, so that `COPY apps/ ./apps/` no longer ships the local `apps/mercato/.mercato` directory (Next.js distDir caches, logs, queue state) into the image.

## Scope

- Root `.dockerignore`: replace `apps/mercato/.mercato/generated` with `apps/mercato/.mercato`; add `.ai` and `.claude`.
- `packages/create-app/template/.dockerignore`: the same change for a standalone app (`.mercato`, `.ai`, `.claude`), because its `COPY . .` has the same problem.
- `scripts/__tests__/dockerignore.test.mjs`: assert the new exclusions and that the source the Dockerfiles copy stays in the context.

Ported from a commit on the performance test branch (never merged). Only the general part is taken; the perf harness entries stay on that branch.

## Non-goals

- No Dockerfile, compose, or build script change.
- The repo-root `.mercato` (starter state) and the template's runner stage copying the in-container Next build cache (issue #10185) are out of scope.

## Implementation Plan

### Phase 1: Ignore rules and tests

- 1.1 Update both `.dockerignore` files and extend the dockerignore test.

### Phase 2: Verification

- 2.1 Check that no Dockerfile stage, compose file, build script or generator needs the newly ignored paths; measure the context with and without the change; build the image.

## Risks

- A build step that reads `.ai` or something under `.mercato` from the context would break. Mitigated by the code check and a real image build.

## Progress

PR: #11368

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Ignore rules and tests

- [x] 1.1 Update both `.dockerignore` files and extend the dockerignore test — f58d40f7a6

### Phase 2: Verification

- [x] 2.1 Verify no build path needs the ignored paths, measure the context, build the image — verification only, no code change
