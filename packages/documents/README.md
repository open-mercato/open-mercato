# @open-mercato/documents

Collaborative internal documents for Open Mercato: a tenant/organization-scoped backoffice module where staff co-author rich-text documents in real time (TipTap + Yjs), organized in folders, shared per-document (owner / editor / commenter / viewer), annotated with inline comments + @mentions, versioned, and exported to `.docx`/PDF.

Spec: [Documents collaborative editor](../../.ai/specs/2026-07-08-documents-collaborative-editor.md).

## Shared PDF renderer

Server-side modules can import `resolveChromiumExecutablePath` alongside `renderPdfWithChromium` from `@open-mercato/documents/modules/documents/lib/pdfRenderer`. The resolver returns the trimmed `DOCUMENTS_PDF_CHROMIUM_PATH`, then the trimmed `PUPPETEER_EXECUTABLE_PATH`, then the first existing common Chrome/Chromium path on macOS or Linux. It returns `null` when no path is available. Configured paths are returned without a filesystem check, matching document export behavior. Pass the resolved path as the renderer's required `executablePath` and handle `null` before rendering.

## Realtime collaboration sidecar (M2)

Real-time editing is served by a **Hocuspocus WebSocket sidecar** — a separate long-lived Node process, **not** a Next.js route (App Router route handlers can't hold long-lived sockets). Entry: [`server/documents-collab-server.ts`](server/documents-collab-server.ts).

### Start a local project

In a new standalone project with Documents enabled, run `yarn dev`. The app starts the installed collaboration server, shares a temporary signing key with it and stops it on shutdown. No second command or collaboration Redis instance is required. The server uses loopback port 4101, or a free port if 4101 is busy. An explicit port or public URL disables that fallback.

For an existing project, upgrade the CLI and Documents together, run `yarn generate` and add `DOCUMENTS_COLLAB_DEV_AUTO=true` to the app’s development environment. Leave the mode and both WebSocket URL settings empty to use automatic startup. If your old template supplied a local Redis URL, clear `DOCUMENTS_COLLAB_REDIS_URL` for single-node use. Clear `DOCUMENTS_COLLAB_PORT` to allow a free port when 4101 is busy. Existing projects without this setting keep their previous behavior.

Run `yarn mercato documents doctor` from the app directory while the app runs. It checks the configured mode and the service’s HTTP readiness. In managed development it reads the selected port from `.mercato/documents-collab.json`. To verify the browser path, share a document with another editor, open it in separate signed-in browser profiles, select **Edit** in both and type. Check for **Live**, each other’s named carets and changes in both directions. Reload to verify persistence.

### Deploy one managed server

Use `yarn start` (`mercato server start`) in a long-lived Node deployment. Set `DOCUMENTS_COLLAB_MODE=managed`, `APP_URL=https://app.example.com` and a persistent, randomly generated `DOCUMENTS_COLLAB_JWT_SECRET_V2` in the deployment’s secret store. The app advertises `wss://app.example.com/documents-collab` by default. Terminate TLS at the proxy and forward upgrades to the private listener on the same host. For example, add this location to the HTTPS server in Nginx.

```nginx
location = /documents-collab {
    proxy_pass http://127.0.0.1:4101;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Origin $http_origin;
    proxy_set_header Cookie "";
    proxy_set_header Authorization "";
    proxy_read_timeout 120s;
}
```

Keep the original query string, including `collaborationGeneration`. The service authenticates document capabilities over the socket. Keep the listener private, and allow the exact browser origin in the service configuration. The managed doctor checks the upstream directly. A successful health check leaves proxy routing, authentication and document synchronization unverified.

### Run a separate server

For an independently scaled service, a serverless web app or the full-app Compose profile, use `DOCUMENTS_COLLAB_MODE=external` and set `DOCUMENTS_COLLAB_URL` to the browser’s WebSocket endpoint. Use `wss://` on HTTPS. Restart the web runtime after changing it. The token response and Content Security Policy pick up the runtime URL without a rebuild. Without an explicit mode, either URL selects external operation and the runtime URL wins.

Run `yarn documents:collab` from the standalone app, `yarn workspace @open-mercato/documents collab:prod` from a built workspace, or enable the `documents-collab` Compose profile. Use the same app version, database, encryption configuration and v2 signing secret as the web service. Configure the exact browser origin. External doctor checks `/healthz` at the endpoint origin. If your proxy exposes only WebSocket upgrades, check the private service’s `/healthz` directly for HTTP 200. HTTP 503 indicates the service is unavailable.

Multiple replicas need shared Redis and a deployment-specific key prefix for edits and presence. The server bootstraps the app’s registry and ORM via `bootstrapFromAppRoot()` and opens a fresh request scope per document load or store.

### Environment

| Var | Where | Default | Purpose |
|---|---|---|---|
| `DOCUMENTS_COLLAB_MODE` | app | inferred | `managed`, `external` or `off`. Explicit `off` disables the endpoint even if a URL is configured |
| `DOCUMENTS_COLLAB_DEV_AUTO` | app | true in new templates | Opt into managed development when mode and URLs are empty. Ignored in production |
| `DOCUMENTS_COLLAB_URL` | app | unset | Runtime browser endpoint. Takes precedence over the legacy build setting |
| `DOCUMENTS_COLLAB_PORT` | sidecar | `4101` | WebSocket listen port |
| `DOCUMENTS_COLLAB_REDIS_URL` | sidecar | unset (or `REDIS_URL` outside managed development) | Redis used to synchronize Yjs updates and awareness across sidecar replicas. When neither is set the sidecar runs single-node mode and logs a startup warning; multi-instance deployments require Redis |
| `DOCUMENTS_COLLAB_REDIS_PREFIX` | sidecar | development-only local namespace | Deployment-scoped Redis key prefix. Required whenever Redis is configured in production. All replicas in one deployment must share it; deployments using the same Redis database must use different values |
| `NEXT_PUBLIC_DOCUMENTS_COLLAB_URL` | app | unset | Legacy browser endpoint retained for existing builds |
| `DOCUMENTS_COLLAB_ALLOWED_ORIGINS` | sidecar | local/test: all | comma-separated exact browser origins allowed during the WebSocket handshake. In production the sidecar requires an allowed origin, sourced from this var **or** `APP_URL`/`NEXT_PUBLIC_APP_URL` |
| `DOCUMENTS_COLLAB_JWT_SECRET_V2` | app + sidecar | temporary in managed development | shared secret for v2 capability tokens; must contain at least 32 UTF-8 bytes. When required and missing, the app mints no token and clients fall back to non-collaborative editing |
| `DOCUMENTS_COLLAB_JWT_SECRET` | app + sidecar | — | optional v1 rollout secret; the sidecar accepts legacy v1 tokens **only** while this is set to a ≥32-byte value that differs from the v2 secret |
| `DOCUMENTS_COLLAB_APP_ROOT` | sidecar | auto-resolved | app root for `bootstrapFromAppRoot` (defaults to the resolved mercato app) |
| `DOCUMENTS_COLLAB_START` | sidecar | on | set `off` to import the module without auto-starting the server (used by tests) |
| `DATABASE_URL` | sidecar | — | required for the cross-process event bridge (force-close on unshare/delete/restore) |
| `DOCUMENTS_PDF_CHROMIUM_PATH` | app (M4) | auto-probe | Chromium/Chrome executable for PDF export (falls back to `PUPPETEER_EXECUTABLE_PATH` then common system paths) |

### Security model (the sidecar is the chokepoint)

1. The browser never holds the raw httpOnly session token. It calls `GET /api/documents/[id]/collab-token`, which verifies the session server-side, computes the caller's effective per-doc capabilities, and returns a **~60s** v2 token scoped to the actor, tenant, organization, document, tier, and read-only state on a dedicated collaboration audience.
2. `onAuthenticate` verifies the v2 secret, expiry, audience, room binding, tenant/organization scope, and the browser `Origin`; viewer/commenter connections are read-only and failures deny by default.
3. Write enforcement is Hocuspocus's native `connection.readOnly` (drops a read-only connection's `syncStep2`/`update` messages while still serving reads/awareness), a fresh authorization check before every writable frame is applied, and an `onStoreDocument` read-only-tier early-return.
4. `onLoadDocument`/`onStoreDocument` open a **fresh request-scoped container per operation** and scope every `DocumentContentService` query by the token's `{ tenantId, organizationId }`. Persist writes `yjs_state` + materializes `content_html`/`content_text` + reindexes.
5. `documents.document.deleted` / `.unshared` / `.version.restored` (all `crossProcessBroadcast: true`, not browser `clientBroadcast` events) reach the sidecar over the cross-process pg bridge and force-close the affected room; a "closing" flag suppresses the room's final store so a restore can't be clobbered.

### Degrade

When collaboration is disabled or initial sync fails, authorized editors can continue in single-user mode. Saves use the content row’s optimistic lock. The editor reports disabled or invalid configuration, a service it cannot reach, or a socket that opened without syncing. Viewers, commenters and users who lose editing access stay read-only.

After fixing a connection problem, choose **Retry collaboration**. The editor waits for pending saves and refreshes the content revision before attempting to join. Conflicts or failed saves leave the draft in place. Resolve those before retrying. An already synchronized session reconnects automatically after transient outages. Keep it open until pending changes synchronize or save a recovery copy.

Redis replication is transport-only: the authenticated source replica owns
persistence and publishes its exact Yjs state only after that store succeeds.
A dedicated command-bounded publisher releases the store lock before fanout;
if Redis never acknowledges the release, the sidecar resumes after the lock's
expiry instead of retaining Hocuspocus' save mutex indefinitely. Redis
delivery failures retain and retry only the latest durable state for each room,
so post-store Redis recovery never blocks later PostgreSQL persistence. Each
durable frame carries the content collaboration generation, and replicas reject
pre-restore frames before they can merge stale Yjs structs into a replacement room.
The `OMDF1` generation envelope predates the module's first release. Any future
wire-version change must use a coordinated, non-overlapping sidecar rollout
(drain and restart every replica); mixed wire versions are intentionally rejected.
A receiving replica validates the complete merged state before applying or
broadcasting it and never competes for the durable store lock with an empty
authorization context. Receivers subscribe before reading their scoped
PostgreSQL snapshot and retain the loading Y.Doc until registration, so a
durable publish racing that read cannot be dropped. Set
`DOCUMENTS_COLLAB_REDIS_PREFIX` to the same deployment-specific value on every
replica so collaboration traffic cannot cross application environments that
share a Redis database.

The real multi-instance regression starts two Hocuspocus servers plus isolated
Redis and PostgreSQL containers, edits through both replicas, and verifies the
merged Yjs state in PostgreSQL:

```bash
yarn workspace @open-mercato/documents test:multi-instance
```

The main CI workflow runs this command as the required Docker-capable
`documents-multi-instance` job, independently from the standard Jest suite
where the test remains skipped by default.
