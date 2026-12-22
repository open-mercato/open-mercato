# Documents collaboration runtime

[Source specification](../2026-12-21-managed-documents-collaboration.md) · [Deployment guide](../../../packages/documents/README.md#realtime-collaboration-sidecar-m2)

## Standalone development startup

The CLI SHALL start one app-local collaboration server for a fresh Documents-enabled development app.

### First local launch
- WHEN a developer runs `yarn dev` with the new scaffold defaults
- THEN two authorized editors exchange edits and see each other’s named cursors without configuring secrets, running another command or provisioning Redis.

### Existing installation
- WHEN an app lacks the new opt-in and mode
- THEN an explicit endpoint continues to use its external service and an unconfigured app remains in single-user mode.

Frozen by: `packages/create-app/src/lib/template-env-parity.test.ts`

## Runtime endpoint discovery

The server SHALL advertise a validated endpoint and allow precisely its origin in the Documents contribution to CSP.

### Reusing a production build
- WHEN the operator sets a runtime WSS URL and restarts the app
- THEN the browser uses the new endpoint with its query and current collaboration generation, and CSP no longer adds the previous endpoint.

Frozen by: `packages/documents/src/modules/documents/__tests__/collabTokenRoute.test.ts` and `packages/documents/src/modules/documents/__tests__/contentSecurityPolicy.test.ts`

## Collaboration diagnostics

The CLI and editor SHALL explain the last verifiable stage of connection without revealing credentials.

### Reachable service without sync
- WHEN the service passes readiness but the browser opens a socket without completing initial sync
- THEN doctor reports service readiness with session sync unverified and the editor reports an unsynchronized session.

## Recovery from initial fallback

The editor SHALL permit a new collaboration attempt only after protecting local edits and refreshing the content revision.

### Editing during an outage
- WHEN a save fails, conflicts or is still pending during recovery
- THEN the editor retains the draft and cannot replace it with a new session.

### Service restored
- WHEN the latest fallback edit saves and recovery proceeds
- THEN the editor uses fresh server content, its matching revision and a new generation-bound session, even if a second connection attempt fails.

Frozen by: `packages/documents/src/modules/documents/__tests__/collaborationInitialSync.test.tsx`
