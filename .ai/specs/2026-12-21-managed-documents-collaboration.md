# Managed Documents collaboration for standalone apps

Extends: .ai/specs/2026-07-08-documents-collaborative-editor.md

## 📝 TLDR

A new standalone app registers Documents, but developers must currently start and configure its WebSocket service separately. Under [#13685](https://github.com/open-mercato/open-mercato/issues/13685), `yarn dev` will start the existing service and enable live editing and named cursors. Production operators can opt into the same lifecycle or run their own service.

## Overview

The first phase covers startup and evidence of readiness. The second covers safe return from fallback. The existing editor design continues to govern Yjs content, permissions, revocation, restoration and persistence.

## 📝 Problem Statement

The template’s `documents:collab` command runs a second process. An empty endpoint or missing signing key leaves the editor in single-user mode. The full-app Compose health check accepts even the sidecar’s 503. Operators need to distinguish a running process, a reachable endpoint and a synchronized editor.

## 📝 Proposed Solution

Make the platform CLI supervise the app’s compiled Hocuspocus service in managed mode. Share one runtime decision across endpoint discovery, CSP and `yarn mercato documents doctor`. Keep explicit external deployments and disabled installations working. Offer recovery only when it protects unsaved work and the current content revision.

Use the distinction between connection, authentication and synchronization in [Hocuspocus provider events](https://tiptap.dev/docs/hocuspocus/provider/events). Keep [Redis fanout](https://tiptap.dev/docs/hocuspocus/server/extensions/redis) for replicas and the existing database for durability. A single local server needs neither another service nor a new dependency.

## 📝 Delta

### Capability: documents-collaboration-runtime

#### MODIFIED Requirement: Standalone development startup

The CLI SHALL start one app-local collaboration server for a fresh Documents-enabled development app.

##### Scenario: First local launch
- WHEN a developer runs `yarn dev` with the new scaffold defaults
- THEN two authorized editors exchange edits and see each other’s named cursors without configuring secrets, running another command or provisioning Redis.

##### Scenario: Existing installation
- WHEN an app lacks the new opt-in and mode
- THEN an explicit endpoint continues to use its external service and an unconfigured app remains in single-user mode.

Frozen by: `packages/create-app/src/lib/template-env-parity.test.ts`

#### MODIFIED Requirement: Runtime endpoint discovery

The server SHALL advertise a validated endpoint and allow precisely its origin in the Documents contribution to CSP.

##### Scenario: Reusing a production build
- WHEN the operator sets a runtime WSS URL and restarts the app
- THEN the browser uses the new endpoint with its query and current collaboration generation, and CSP no longer adds the previous endpoint.

Frozen by: `packages/documents/src/modules/documents/__tests__/collabTokenRoute.test.ts` and `packages/documents/src/modules/documents/__tests__/contentSecurityPolicy.test.ts`

#### ADDED Requirement: Collaboration diagnostics

The CLI and editor SHALL explain the last verifiable stage of connection without revealing credentials.

##### Scenario: Reachable service without sync
- WHEN the service passes readiness but the browser opens a socket without completing initial sync
- THEN doctor reports service readiness with session sync unverified and the editor reports an unsynchronized session.

#### MODIFIED Requirement: Recovery from initial fallback

The editor SHALL permit a new collaboration attempt only after protecting local edits and refreshing the content revision.

##### Scenario: Editing during an outage
- WHEN a save fails, conflicts or is still pending during recovery
- THEN the editor retains the draft and cannot replace it with a new session.

##### Scenario: Service restored
- WHEN the latest fallback edit saves and recovery proceeds
- THEN the editor uses fresh server content, its matching revision and a new generation-bound session, even if a second connection attempt fails.

Frozen by: `packages/documents/src/modules/documents/__tests__/collaborationInitialSync.test.tsx`

## 📝 Architecture

### Ownership and precedence

`packages/cli` owns process lifecycle. Documents owns endpoint validation, token issuance, editor state and the existing server. The create-app template selects the new development default. Resolve these rules in order.

| Input | Effective behavior |
| --- | --- |
| Documents absent or disabled | No child or required dependency. Existing app startup continues. |
| Explicit `DOCUMENTS_COLLAB_MODE=off` | No managed child or advertised endpoint, even with a legacy URL. |
| Explicit `managed` or `external` | Managed owns one child. External expects a separate service and never spawns one. Invalid mode is a configuration error. |
| No mode, nonempty `DOCUMENTS_COLLAB_URL` or `NEXT_PUBLIC_DOCUMENTS_COLLAB_URL` | External. The server reads the runtime variable first. Invalid explicit input never falls through to automatic startup. |
| No mode or URL | The new scaffold opts into managed development via `DOCUMENTS_COLLAB_DEV_AUTO=true`. Otherwise off, including production. |

Integrate with the managed process lifecycle in `packages/cli/src/mercato.ts` for `server dev` and `server start`. Preserve the lightweight development bootstrap, existing server lock and worker lifecycle. Resolve the installed `@open-mercato/documents/collab-server` from the app root as in `packages/documents/src/modules/documents/__integration__/helpers/collabSidecar.ts`. Use the compiled app-local package and the same app root, database, tenant encryption and event configuration as the web process. Never import the service into Next.js. Keep the existing DI bootstrap and request scopes.

In development, supply an ephemeral high-entropy v2 secret to both processes when absent. Never overwrite an invalid explicit secret, write a secret to disk, put it in arguments or publish it to the browser. Use the actual browser origin and a loopback WebSocket endpoint on `DOCUMENTS_COLLAB_PORT` (default 4101). Avoid requiring a collaboration Redis service through either the scaffold default or inherited `REDIS_URL`. Keep external Redis configuration intact.

Check readiness with a deadline. An occupied port, failed resolution, timeout or child exit must surface a diagnostic and preserve safe single-user editing. Never adopt or stop another process on the port. On web exit, restart, SIGINT or SIGTERM, stop the owned child once, allow the existing durable store drain, bound shutdown and reap it. Preserve failure reporting and release the port before replacement.

### Production deployment

Production managed startup requires explicit `managed`, a persistent `DOCUMENTS_COLLAB_JWT_SECRET_V2` (at least 32 UTF-8 bytes, distinct from any legacy secret) and a trusted configured origin. No development secret generation. Default to `wss://<configured-app-host>/documents-collab` for the HTTPS app. Supply a working reverse proxy example using the [WebSocket upgrade headers](https://nginx.org/en/docs/http/websocket.html), preserving the browser’s original `Origin` and entire query including `collaborationGeneration`. Keep the upstream private. Do not infer the destination from untrusted request headers.

For external mode, run `yarn documents:collab` or the existing opt-in Compose service independently with the matching secrets, origin allowlist and app configuration. Multiple replicas require the existing shared Redis fanout and deployment-specific prefix. Retain the single-instance option. Compose health must fail on 503. Check readiness separately from the browser’s actual upgrade and sync.

## Data Models

No schema, migrations, new PII, content format, retention or data-exit changes. Existing Yjs stores, ephemeral awareness, tenant and organization filters, per-document permissions, archive restrictions, revocation and version restore remain authoritative. Reuse scoped content reads and the current guarded `documents.content.replace` command, including undo and side effects.

## API Contracts

- `GET /api/documents/[id]/collab-token` keeps its authenticated `documents.view` check, document capability check, API-key rejection, response fields, status codes and private no-store headers. Add optional `collaborationStatus` with `disabled`, `misconfigured` or `configured` to the Zod response and OpenAPI. Older responses still work. Unavailable configuration returns `url: null`. A configured response preserves the scoped generation and existing capability lifetime. Use the existing request context and reads, with zero extra queries or network probes per token.
- Use the same endpoint resolver in the route and CSP. Reject malformed or credential-bearing destinations and production loopback under existing production rules. Preserve explicit supported WS/WSS deployments, emit only the exact validated origin in `connect-src`, and keep the query out of CSP and diagnostics.
- `yarn mercato documents doctor` runs read-only checks for mode, configuration and endpoint reachability with bounded timeouts. For a managed development run, inspect the live service without requiring the ephemeral key in the caller’s shell. Check the existing `GET /healthz` contract (200, service `documents-collab`, status `ok`, capability token version 2). Distinguish intentional off, invalid configuration, unreachable service and readiness. Explain when public routing or document sync still needs verification. Never print keys, tokens, connection strings, raw query values or unfiltered exceptions.
- `GET/PUT /api/documents/[id]/content` and version APIs retain existing contracts. Keep the content row’s `updatedAt` separate from metadata timestamps and socket generations.

## 📝 UI/UX

Show localized status in the existing editor. Distinguish disabled, configuration error, unreachable endpoint, socket without initial synchronization, live, and reconnecting/offline after sync. Report live only after positive provider sync. Preserve read-only restrictions on denial and reset. Reuse semantic status tokens, a polite accessible status region and a keyboard-operable shared button for retry. Keep messages actionable without exposing server details.

1. For a recoverable initial fallback, prevent overlapping retries and drain debounced and in-flight writes using `saveNow`. Use the existing `apiCall`, `useGuardedMutation`, optimistic header and conflict handling. A 409, save failure, new edit or navigation invalidates the transition. Preserve the draft and recovery controls.
2. After success, reload authoritative content and its matching revision, then obtain a fresh token and start with a fresh Y.Doc. A full detail reload is sufficient if guarded against edits during navigation. Never apply the old HTML to the fresh room or reuse the pre-save revision on a second fallback.
3. After successful initial synchronization, retain the provider’s offline reconnect behavior. Recheck user, document, generation and permissions on refresh. On restore or revocation retire stale resources, preserve allowed manual draft recovery and never replay old edits into a replacement generation.

### Frontend Architecture Contract

`/backend/documents/[id]` keeps its server page, `DocumentPageClient` shell and dynamic editor island. The server owns configuration and authorization. No new global provider, bootstrap import or client page root.

| Existing client file | Browser responsibility and cleanup |
| --- | --- |
| `DocumentEditorIsland.tsx` | Own session transitions and reject stale callbacks on remount. |
| `useDocumentCollaboration.ts` | Own provider events, Y.Doc and timers. Dispose on exit. |
| `DocumentEditorSurface.tsx`, `useFallbackContentPersistence.ts` | Coordinate editor input, save barrier and guarded navigation. |
| `EditorStatusPresence.tsx` | Announce state and expose retry within the island. |

Keep browser dependencies lazy. Extend existing hooks minimally and extract new logic into leaves under 300 lines. Retain zero editor runtime in list chunks, detail shell ≤350 KiB gzip and dynamic editor entry ≤750 KiB gzip. Check hydration and interaction, `yarn check:client-boundaries`, `yarn documents:check-bundles` after the app build and process cleanup across restarts.

## Migration & Backward Compatibility

Upgrade CLI and Documents together. Existing apps opt in explicitly or copy the new development setting. Document the settings, proxy, readiness semantics, rollout and rollback in the package guide and an `upgrade-notes/unreleased/` fragment. Maintain the template’s environment parity with the app. No CLI command, flag, API field, legacy endpoint setting or discovery contract is removed. Drain managed sessions before reverting to external or off, restart the app and retain stored content. Unsaved browser edits still require recovery before a switch.

## 📝 Risks & Impact Review

| Severity and area | Failure and mitigation | Residual risk |
| --- | --- | --- |
| High, content | Retry races a save or restore. Fence edits, refresh the revision and generation, and retain drafts on failure. | Conflicting edits can need manual reconciliation. |
| High, access | A bad origin, wrong key or stale permission grants an invalid session. Keep exact origin and capability checks and fail closed. | A mismatched deployment can interrupt live editing. |
| Medium, operations | A dead child, port collision or broken proxy leaves HTTP available. Verify service identity, surface the failed stage and drain owned processes. | Only an authorized browser proves document sync. |

## 📋 Phasing

1. **Startup and diagnostics.** A new scaffold reaches a live session. Legacy and production defaults stay unchanged.
2. **Recovery.** A user who starts in fallback can retry safely. This phase also works with an existing external service.

Ship both phases in one implementation PR after local end-to-end verification.

## 📋 Implementation Plan

### Phase 1 — Startup and diagnostics

1. **Characterize the current behavior.** Run the template, token and CSP tests named under Delta against existing behavior. Add missing baseline assertions for template defaults and nullable endpoints before changing them.
2. **Resolve configuration and launch the service.** Test the mode matrix, absent module, compiled app resolution, secret handling, failed startup, port collision, readiness and signal cleanup. Verify doctor output and redaction, then enable the fresh scaffold default.
3. **Wire runtime discovery and deployment.** Test token and CSP parity, the actual proxy upgrade with original origin and query, generation after restore, rejected origins, 503 readiness and production startup without a secret. Verify two endpoint changes and explicit off on the same build in `TC-DOCUMENTS-032.spec.ts`.

### Phase 2 — Recovery

1. **Characterize initial fallback.** Run `collaborationInitialSync.test.tsx` before changing the editor and pin the current timeout and retained offline draft behavior.
2. **Protect recovery.** Exercise delayed and failed PUTs, stale 409, second fallback, positive sync, loss after sync, reset, revocation and teardown in editor tests. Verify translations and client boundaries.
3. **Run integration and local end-to-end checks before the PR.** Add `packages/documents/src/modules/documents/__integration__/TC-DOCUMENTS-031.spec.ts` alongside TC-DOCUMENTS-009 and TC-DOCUMENTS-017. Create scoped users, shares and documents per test and clean them up in teardown. Across the suite, exercise the following paths under `/api/documents/[id]`.

   | Path | Expected evidence |
   | --- | --- |
   | `GET /collab-token` | Correct status, capabilities and generation, rejection of unauthorized users. |
   | `GET/PUT /content` | Durable save, preserved draft on stale revision and fresh revision after retry. |
   | `POST /versions`, `POST /versions/[versionId]/restore` | A saved version restores in both tabs without stale replay. |
   | `POST/DELETE /shares` | Viewer stays read-only and permission removal terminates access. |

   Scaffold a fresh standalone app from locally packed packages, then run `yarn dev` without the test launcher or collaboration overrides. In two browser contexts in Edit mode verify named cursors, bidirectional edits, persistence after reload, outage, safe recovery and shutdown. Also check the monorepo and external/off paths.
4. **Archive the Delta** into `.ai/specs/capabilities/documents-collaboration-runtime.md` with the implementation.

## Final Compliance Report — 2026-12-21

| Rule source | Design assessment |
| --- | --- |
| Root, CLI and create-app AGENTS | App-local dependency resolution, additive contracts, template parity and dual-environment validation planned. |
| Core, shared and UI guidance | Existing authorization, guarded content writes, i18n and lazy editor boundaries retained. No new entities, event contracts, caches or CRUD surface. |
| Specs and QA AGENTS | Scoped integration fixtures, lifecycle tests and rollback specified. Execution evidence belongs to the implementation. |

## Implementation and verification

- Startup uses the installed Documents package, a bounded IPC readiness handshake and one supervised child. A busy default development port triggers a retry on a free loopback port. An explicit port stays fixed. The supervisor retries unexpected exits up to three times. The development marker contains only a PID and port and is withdrawn when shutdown begins.
- The editor remounts the collaboration session after the latest guarded save and a fresh content read. It cancels recovery on intervening edits, navigation or conflict. Already synchronized providers keep their existing reconnection path.
- The generated standalone app was tested using locally packed packages, a disposable PostgreSQL instance and the template configuration. TC-DOCUMENTS-031 exercised delayed sync, fallback editing, retry, a named cursor, two-way edits, persistence after reload and a downgrade to viewer. The Nginx example was checked with a local TLS upgrade and a test upstream that recorded the original Origin and generation query.
- Repeating the standalone run with 4101 occupied verified automatic port selection, doctor discovery, two-editor recovery, marker removal and socket release. The production integration run passed TC-DOCUMENTS-031 and TC-DOCUMENTS-032. The native app typecheck and Documents bundle budgets passed against that build.
- [Runtime capability](capabilities/documents-collaboration-runtime.md) and [deployment guide](../../packages/documents/README.md#realtime-collaboration-sidecar-m2).

## Changelog

- 2026-12-21 — Implemented the two phases together and added TC-DOCUMENTS-031 and TC-DOCUMENTS-032.

- 2026-12-21 — Specified managed development startup, production routing, diagnostics and recovery for #13685.

### Review — 2026-12-21

The design retains scoped authorization, the guarded content command and no-store token responses. Performance verification covers process cleanup and lazy editor budgets. Independent scope review identified recovery as separately shippable. The implementation plan separates it from startup so either phase can be verified independently.
