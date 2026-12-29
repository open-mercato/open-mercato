# Execution Plan: Cross-process event transport providers

Source doc: .ai/specs/2026-12-07-cross-process-event-transport-providers.md
Refs: #11889
Engine: om-auto-create-pr (steps: 9, --loop: no)

## Goal

Complete the cross-process event transport provider specification by extracting the default PostgreSQL `LISTEN/NOTIFY` bridge into `@open-mercato/event-transport-provider-postgres` (enabled by default in the monorepo app and standalone template), adding the optional first-party Core NATS npm package (`@open-mercato/event-transport-provider-nats`), wiring private-lane scoping for the Documents sidecar and operator diagnostics, qualifying both providers against real PostgreSQL and Core NATS containers plus packed standalone builds, verifying live behavior with `om-auto-qa-pr`, and publishing PR package previews.

## Scope

- Extract PostgreSQL `Pool`/`Client`/`LISTEN`/`pg_notify` mechanics from `packages/events/src/bridge.ts` into a new public MIT npm workspace package `@open-mercato/event-transport-provider-postgres` (`open-mercato/postgres`), registered and enabled by default in `apps/mercato/src/providers/event-transport.ts` and `packages/create-app/template/src/providers/event-transport.ts`, and shipped as a dependency of `@open-mercato/events` for zero-config compatibility.
- Preserve 100% compatibility with the existing `@open-mercato/events/transport` v1 contract (already consumed by `@open-mercato/enterprise-event-transport-kafka`), `publishCrossProcessEvent`, `registerCrossProcessEventListener`, `CROSS_PROCESS_EVENT_INSTANCE_ID`, and enterprise `configureDatabaseTransport` / `instrumentDatabasePool` hooks.
- Add `@open-mercato/event-transport-provider-nats` (`open-mercato/nats`) as an optional public MIT npm workspace package using `@nats-io/transport-node` with validated deployment namespace → exact subject mapping, TLS enforcement for non-loopback servers, no queue groups, bounded disconnected buffering, sanitized errors, and disconnect/rejoin readiness signaling.
- Update `packages/documents/server/documents-collab-server.ts` to register on `{ lane: 'private' }` so the Documents sidecar never opens a browser-lane broker connection.
- Add operator diagnostics (`mercato events transport-status`), shared transport conformance tests, real PostgreSQL + Core NATS two-replica/recovery/benchmark qualification tests, and packed standalone build verification.
- Update `BACKWARD_COMPATIBILITY.md`, `apps/docs`, `packages/events/AGENTS.md`, `packages/create-app`, Docker/CI/preview packaging files, and `.ai/specs/capabilities/cross-process-event-transport-providers.md`.

### Non-goals

- Moving private coordination (`crossProcessBroadcast`) off PostgreSQL.
- Adding a browser settings screen or event replay store.
- Modifying `@open-mercato/enterprise-event-transport-kafka` contract semantics.

## Implementation Plan

### Phase 1: Stock PostgreSQL Event Transport Package & Bridge Extraction
- 1.1 Create `@open-mercato/event-transport-provider-postgres` npm package with extracted PostgreSQL `Pool`/`Client`/`LISTEN`/`pg_notify` mechanics, enterprise lifecycle hooks, settings validation, and unit tests.
- 1.2 Refactor `packages/events` runtime and `bridge.ts` to delegate PostgreSQL mechanics to `@open-mercato/event-transport-provider-postgres`, add conformance harness, scope Documents sidecar to `{ lane: 'private' }`, and add real PostgreSQL bridge tests.

### Phase 2: Default Registration, Template Sync & Diagnostics
- 2.1 Enable `@open-mercato/event-transport-provider-postgres` by default in `apps/mercato` and `packages/create-app/template`, sync `.env.example`, Docker, Jest resolver, preview workflows, and add sanitized `mercato events transport-status` diagnostics.

### Phase 3: Core NATS Provider Package & Real-Broker Qualification
- 3.1 Create optional `@open-mercato/event-transport-provider-nats` npm package with strict settings validation, exact namespace subject mapping, TLS, bounded buffering, reconnect readiness, and unit/conformance tests.
- 3.2 Run real PostgreSQL + Core NATS container qualification (two web replicas, separate publisher, namespace isolation, disconnect/503/rejoin recovery, Documents sidecar independence, persistent subscriber independence, packed standalone builds, and bursty progress DB-connection/notification comparison).

### Phase 4: Docs, Capability Archive, Validation, Review, QA & Preview Publish
- 4.1 Update `BACKWARD_COMPATIBILITY.md`, architecture/module docs, and archive completed capability in `.ai/specs/capabilities/cross-process-event-transport-providers.md`.
- 4.2 Run full validation gate (`build:packages`, `generate`, `i18n`, `typecheck`, `test`, `build:app`, `template:sync`, `check:client-boundaries`).
- 4.3 Run `om-auto-review-pr` autofix review loop and address all findings.
- 4.4 Run `om-auto-qa-pr` live verification with screenshots and publish PR package previews.

## Risks

- Circular workspace dependency between `@open-mercato/events` and `@open-mercato/event-transport-provider-postgres`: avoided by keeping `@open-mercato/event-transport-provider-postgres` free of runtime dependencies on `@open-mercato/events`.
- Existing Jest tests in `packages/events` mock `pg` directly: preserved because `@open-mercato/event-transport-provider-postgres` resolves from source via `scripts/jest-typescript-resolver.cjs` and imports `pg` normally.
- Explicit selection of `open-mercato/postgres` vs alternate broker (`open-mercato/nats`, Kafka): keep default and explicit PostgreSQL on the single PostgreSQL channel without dropping browser envelopes, while explicit alternate brokers enforce strict browser/private lane separation and SSE 503 recovery.

## Progress

PR: #12568

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Stock PostgreSQL Event Transport Package & Bridge Extraction

- [x] 1.1 Create `@open-mercato/event-transport-provider-postgres` npm package — `43ad9341c3`
- [x] 1.2 Refactor `packages/events` bridge and runtime to use the PostgreSQL package and scope Documents sidecar — `33893e925d`

### Phase 2: Default Registration, Template Sync & Diagnostics

- [x] 2.1 Enable default PostgreSQL provider in app/template, update tooling/packaging, and add diagnostics CLI — `ad9a0720e8`

### Phase 3: Core NATS Provider Package & Real-Broker Qualification

- [x] 3.1 Create optional `@open-mercato/event-transport-provider-nats` npm package — `d9548ee039`
- [x] 3.2 Qualify Core NATS, PostgreSQL parity, packed standalone builds, and burst comparison against real containers — `c234d97f3b`

### Phase 4: Docs, Capability Archive, Validation, Review, QA & Preview Publish

- [x] 4.1 Update docs, backward compatibility contract, and capability archive — `8db5a18d66`, `6a09e5a301`
- [x] 4.2 Run full validation gate — verified (`build:packages`, `generate`, `template:sync`, `i18n`, `check:dep-versions`, `check:client-boundaries`, `logger:check-console`, `packages:check-peer-deps`, affected unit/container/packed tests, app `typecheck`, `build:app`, eslint)
- [x] 4.3 Run code review and apply fixes — reviewed full diff against `BACKWARD_COMPATIBILITY.md`, `.ai/review-checklist.md`, and diff auto-detections (0 blockers, 0 majors, 0 minors); self-approval limitation surfaced for independent reviewer
- [x] 4.4 Run `om-auto-qa-pr` verification and publish PR package previews — live ephemeral Playwright + CLI QA PASS (`#issuecomment-7705350768`); `package-previews.yml` dispatched for PR #12568
