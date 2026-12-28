# Unthrottled collaboration "save content" frames force a full-document store per frame

Striga finding `43810006-25da-426b-84ae-310f756863e8` (medium, CWE-770 / CWE-799).

## Reproduction

An editor connected to the collaboration sidecar can send `documents.content.save` stateless frames in a loop. Every frame runs a forced Hocuspocus store: full HTML materialization (`yDocToContent`), `Y.encodeStateAsUpdate`, and `persistDocumentContent` (Postgres transaction under a row lock, up to 4 CAS attempts). Work scales with the document size and the frame count, not with what the client sends.

Tests in `packages/documents/src/modules/documents/__tests__/collabServer.test.ts` (`named version durable collaboration barrier`):

- `AC-1: coalesces a burst of save requests for one room into a bounded number of stores`: 20 concurrent `saveContent` calls on one room. Expected at most 2 `persistContent` calls; on origin/main there are 20.
- `AC-2: spaces sequential forced stores of one room by the minimum save interval`: a second save right after a completed one must not store before the minimum interval. On origin/main it stores immediately.

Recorded command: `cd packages/documents && npx jest src/modules/documents/__tests__/collabServer.test.ts -t AC-` (fails on origin/main: 20 stores instead of <= 2; second store not delayed).

## Root cause

`packages/documents/server/documents-collab-server.ts`, `onStateless` (around line 3369) calls `hooks.saveContent`, whose `store` callback runs `runtime.storeDocumentHooks(document, payload, true)` (force, bypassing the Hocuspocus debounce) for every accepted frame. `createCollabHooks().saveContent` (around line 2513) has no room-level coalescing or spacing. The only guard, the `savingConnections` WeakSet, serializes saves per socket and does not bound sequential requests or requests spread over several connections to the same room. Every other inbound path in the file is bounded (payload, pending-byte and per-room budgets); this one is not.

## Blast radius

Searched `grep -rn "storeDocumentHooks\|onStateless" packages/documents/server packages/documents/src` and `grep -rln "@hocuspocus/server" packages apps` (only `packages/documents` uses Hocuspocus).

- `documents-collab-server.ts` `onStateless` -> `saveContent` forced store: **affected**, fixed here.
- `documents-collab-server.ts` `enforceDocumentsCollabSourceStoreOwnership` (`storeDocumentHooks(document, payload)` without force, lock-contention retry): **not affected**, it goes through the Hocuspocus debounce and is triggered by the server, not a client frame.
- Debounced `onStoreDocument` from document updates: **not affected**, debounced by Hocuspocus and bounded by the per-room resource budget.
- Client `saveCollaborativeContent.ts`: sends one request per explicit save and waits up to 15 s (`COLLAB_CONTENT_SAVE_TIMEOUT_MS`), so a spacing delay of 1 s stays inside its timeout.

##### AC-1: a burst of save requests for one room is coalesced
- WHEN many editors' save requests for the same room arrive while a store is queued
- THEN they share one store, each is acknowledged only if the durable snapshot contains its own requested state, and the number of stores stays bounded (at most the one running plus one queued)

##### AC-2: forced stores of one room are spaced
- WHEN a save request arrives less than `DOCUMENTS_COLLAB_CONTENT_SAVE_MIN_INTERVAL_MS` after the previous forced store of that room started
- THEN its store waits until the interval has passed, so a client cannot force more than one full-document store per interval per room

## Follow-ups
- None
