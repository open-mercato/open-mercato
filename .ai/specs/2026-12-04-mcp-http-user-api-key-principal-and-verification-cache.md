# MCP HTTP: personal user API keys as their own principal, plus bounded verification caching

## TLDR

`mcp:serve-http` has one way to authorize a tool call: a per-user `_sessionToken` minted by the web chat. This proposal adds two default-off, operator-controlled options:

1. **`OM_MCP_HTTP_ALLOW_USER_API_KEYS`** lets a regular user-created API key (`omk_...` sent as `x-api-key`) run MCP tools as **its own principal**, with the ACL that key already has on the REST API, without a `_sessionToken`. The provisioned MCP server key, the configured delegation key (`MCP_SERVER_API_KEY`), chat session keys, OpenCode-bound keys and keys with no creating user keep failing closed exactly as they do today.
2. **`OM_MCP_HTTP_API_KEY_CACHE_TTL_SECONDS`** caches only *successful* transport-key verifications for a short time (capped at 300 s). The cache key is a per-process HMAC of the secret. Each cache hit re-reads the live key row, so a deleted, rotated or expired key stops working on the next request. This stops one MCP client from turning every request into a full bcrypt verification and hitting the `429` verification limiter.

Both settings are additive and off by default. With both unset, behavior is unchanged. The spec asks maintainers three design questions before any implementation (see Open Questions for Maintainers below).

## Overview

Spec `2026-11-14-mcp-http-session-required-no-fallback.md` correctly closed #5173: the transport key (provisioned from a superadmin account) must never authorize a tool call by itself, because a chat turn cannot be told apart from an operator at the HTTP layer. It pointed operators who need header-only access at stdio `mcp:serve`.

Spec `2026-11-06-api-key-bcrypt12-rate-limiting.md` moved API keys to bcrypt cost 12 behind a bounded verification limiter. It notes that "cold credentials and cacheless MCP traffic must handle 429 and retry".

Together these leave a gap for a common deployment shape: **remote MCP clients** (IDE assistants, desktop MCP clients, automation) that connect over HTTP to a hosted instance and authenticate as a specific person with that person's own API key.

## Problem Statement

1. **Remote MCP clients cannot authenticate as a user.** A user who creates a personal API key in the backend can call the REST API with it (`x-api-key`) using the key's role-based ACL. The same key sent to `mcp:serve-http`:
   - is accepted for `tools/list`. The list is already filtered by the key's own ACL (`resolveListPrincipal` → `principal: 'api_key'`), so the client sees tools it may use;
   - but every `tools/call` without `_sessionToken` returns `UNAUTHORIZED`;
   - and with the key's own session token it returns `SESSION_EXPIRED`, because `resolveSessionContext` rejects a session key that is not the transport key unless the transport key is the configured delegation key.

   So the listed tools and the callable tools differ, and there is no supported way to fix that for a remote client.
2. **The documented alternatives do not fit remote clients.** Stdio `mcp:serve` starts the full application runtime on the client machine, which needs database and encryption credentials on every client. `mcp:dev` authenticates once at startup for a single key. Neither serves many remote users from one hosted endpoint.
3. **Cacheless verification throttles steady MCP traffic.** An MCP client sends several HTTP requests per user action (initialize, list, call, notifications). `mcp:serve-http` verifies the transport key with `findApiKeyBySecret` on every request, and each verification is a bcrypt-12 comparison admitted by the per-key limiter (about one comparison per recovery window per key). Normal interactive use of one key therefore gets bursts of `429` + `Retry-After`. The application request path avoids this with its existing request-authentication cache (`OM_API_KEY_AUTH_TTL_MS`, success TTL 30 s by default, with a live-row recheck); the MCP HTTP transport has no equivalent.

## Proposed Solution

### A. User-key principal (`OM_MCP_HTTP_ALLOW_USER_API_KEYS`, default `false`)

When the flag is on (parsed with `parseBooleanWithDefault`), a request whose transport key **qualifies** gets a per-request principal built from that key with the existing `resolveApiKeyContext` (the key's own RBAC subject, key tenant/org scope). Tool calls **without** `_sessionToken` use that principal instead of returning `UNAUTHORIZED`.

A key qualifies only when **all** of these hold:

| Check | Rejects |
|---|---|
| Not the configured delegation key (`MCP_SERVER_API_KEY` / `MCP_SERVER_API_KEY_FILE`, constant-time compare, as today) | the chat/OpenCode transport key |
| `name !== '__mcp_server__'` (`DEFAULT_MCP_KEY_NAME`) | the superadmin-owned provisioned server key, even if it is not configured as delegation key |
| `sessionToken`, `sessionTokenHash`, `sessionUserId` all empty | ephemeral chat session keys |
| `opencodeSessionId` empty | OpenCode-bound keys |
| `createdBy` set | machine keys with no owning user |
| Creating user is live: exists, not deleted, same tenant as the key; same organization when the key is organization-scoped (the same rules `getAuthFromRequest` applies to regular keys on the REST path) | keys of deleted users or users moved to another tenant/organization |
| Key tenant is active (`isStaffTenantActive`, as today) | keys of deactivated tenants |

All other paths are unchanged:

- `_sessionToken` present → existing `resolveSessionContext` path, including the delegation rule and `SESSION_EXPIRED`.
- Flag off, or key does not qualify, and no `_sessionToken` → `UNAUTHORIZED` exactly as today.
- Per-tool `requiredFeatures` checks, exposure allow/deny, mutation mode (`deny` / `approval`), the agent-tool rate limit and `recordMcpToolCall` audit run unchanged with the resolved principal. Audit records `principal: 'api_key'` and the key id.
- The `x-om-session-token` header path for `tools/list` is unchanged.

**Why this does not reopen #5173.** #5173 was a confused deputy: a chat turn could borrow the *superadmin transport key's* authority. Here the authority comes from the presented credential itself. It is the same key, ACL and scope the holder can already use on the REST API. Escalation is already blocked when the key is created (`assertActorCanGrantRoles`). The keys a chat or OpenCode turn can reach (delegation key, provisioned server key, session keys, OpenCode-bound keys) are explicitly excluded. A tool argument cannot change which key the HTTP client sends. No branch that grants a transport key someone else's authority is reintroduced.

### B. Bounded verification cache (`OM_MCP_HTTP_API_KEY_CACHE_TTL_SECONDS`, default `0` = off)

Applies to transport-key authentication in `authenticateHttpApiKey` (`lib/http-api-key-auth.ts`), for every key type. Qualification for the user-key principal is still evaluated per request, after the cache.

- **Parsing:** non-negative integer seconds; anything else, or `0`, disables the cache. Values above **300** are clamped to 300.
- **Key:** `HMAC-SHA256(per-process random 32-byte seed, secret)`. The raw secret, its bcrypt hash input, and comparison results for wrong secrets are never stored.
- **Entry:** `{ keyId, keyHash (stored bcrypt hash at verification time), cachedUntil }`, where `cachedUntil = min(now + ttl, key.expiresAt)`. Entries are never written for keys that are already expired.
- **Success-only:** a miss, an invalid secret, an infrastructure error, or `ApiKeyVerificationRateLimitError` is never cached. Wrong secrets always reach the limiter, so brute-force admission is unchanged.
- **Hit path:** re-read the key row by id with `findOneWithDecryption` (`deletedAt: null`). Drop the entry and fall back to full verification if the row is missing, its `keyHash` differs (rotation), or it has expired. Revocation, rotation and expiry therefore take effect on the next request, not after the TTL. Tenant activity and creator liveness (section A) are checked on every request, outside the cache.
- **Bound:** at most **1,000** entries per process with oldest-first eviction; expired entries are removed lazily on lookup.
- **Scope:** process-local and not shared across replicas. Every replica still verifies a key with bcrypt once per TTL.

This cache does not replace the verification limiter. The first verification of a secret, and every verification after an entry expires or is invalidated, still goes through `verifyApiKey` and its admission lanes. The cache only skips re-proving a secret that this process proved within the last few minutes, which is the same trade-off the application path already makes with `OM_API_KEY_AUTH_TTL_MS`.

## Architecture

```
HTTP request (x-api-key) ──► authenticateHttpApiKey
                               ├─ cache hit? ──► live ApiKey row recheck (id, deletedAt, keyHash, expiresAt)
                               └─ miss ───────► findApiKeyBySecret (prefix lookup + limiter + bcrypt) ──► remember on success
                             ──► isStaffTenantActive(key.tenantId)            (every request)
createMcpHttpRequestHandler
   ├─ isDelegationKey = isConfiguredDelegationKey(secret)                     (as today)
   ├─ allowUserKeyPrincipal = flag && isUserScopedTransportKey(key, isDelegationKey) && creatorIsLive(key)
   └─ createMcpServerForRequest(..., allowUserKeyPrincipal)
         ├─ tools/list: resolveListPrincipal (unchanged; already key ACL without session header)
         └─ tools/call:
              _sessionToken present → resolveSessionContext (unchanged)
              else if allowUserKeyPrincipal → resolveApiKeyContext(key)  (resolved once per request)
              else → UNAUTHORIZED (unchanged)
```

Files expected to change: `packages/ai-assistant/src/modules/ai_assistant/lib/http-server.ts`, `lib/http-api-key-auth.ts`, new/extended tests under `lib/__tests__/`, `apps/docs/docs/framework/ai-assistant/mcp.mdx`, `packages/ai-assistant/AGENTS.md` (two-tier auth section), `apps/mercato/.env.example` plus create-app template parity. No other module changes.

## Data Models

None. No entity, column, migration or index change. The feature reads existing `api_keys` columns (`name`, `createdBy`, `sessionToken`, `sessionTokenHash`, `sessionUserId`, `opencodeSessionId`, `keyHash`, `expiresAt`, `deletedAt`, `tenantId`, `organizationId`) and the creating `users` row.

## API Contracts

- **New environment variables (additive, optional):** `OM_MCP_HTTP_ALLOW_USER_API_KEYS` (boolean, default `false`) and `OM_MCP_HTTP_API_KEY_CACHE_TTL_SECONDS` (integer seconds, default `0`, max `300`).
- **HTTP status codes:** unchanged (`401` invalid/expired key, `429` + `Retry-After` on verification overload, `200` MCP responses).
- **Tool-call results:** with the flag on, a qualifying key's call without `_sessionToken` returns the tool result (or the existing `Insufficient permissions` / mutation-mode errors) instead of `UNAUTHORIZED`. All other error codes and shapes are unchanged.
- **Tool schemas:** `_sessionToken` stays injected as today; for qualifying keys it is simply not required. Changing its description is out of scope.
- **Startup log:** `runMcpHttpServer` logs which user-auth mode is active.
- No route, event ID, ACL feature, DI key, widget spot, CLI command or generated-file change (unless maintainers choose the per-key ACL feature in Q1).

## Contribution Design Contract

| Boundary | Contract | Evidence | Visibility | Status |
| --- | --- | --- | --- | --- |
| `runtime_trace` | `x-api-key` → `authenticateHttpApiKey` (cache or `findApiKeyBySecret`) → tenant check → `isConfiguredDelegationKey` → qualification + creator liveness → `createMcpServerForRequest` → `tools/list` via `resolveListPrincipal` / `tools/call` via `_sessionToken` branch, user-key principal, or `UNAUTHORIZED` → `executeTool` (features, exposure, mutation mode) → `recordMcpToolCall` → MCP JSON-RPC result. No queued or async state is added. | Architecture section; planned tests in Verification Map. | `public-text` | covered |
| `authority_ownership` | Source of truth is the live `api_keys` row and its creating user, read per request. Key ACL comes from `rbacService.loadAcl` for the key's own RBAC subject. The cache owns only `{keyId, keyHash, cachedUntil}` and never authority. Precedence: `_sessionToken` path > user-key principal > `UNAUTHORIZED`. Rotation is detected by `keyHash` mismatch, revocation by `deletedAt`, expiry by `expiresAt`. | Qualification table; cache hit-path rules; planned rotation/revocation tests. | `public-text` | covered |
| `transformation_order` | Secret → HMAC digest (cache lookup) → live-row recheck **or** prefix lookup + limiter + bcrypt → tenant check → delegation compare → qualification → ACL load → per-call `_sessionToken` extraction and deletion from args (unchanged) → feature check → execution. The secret is never logged or persisted. Empty or whitespace `x-api-key` is rejected before the cache, as today. | Call-site trace above; planned tests for empty/whitespace/non-`omk_` secrets, Unicode secrets, repeated identical secrets, and a `_sessionToken` that is empty or non-string. | `public-text` | covered |
| `boundedness` | TTL ≤ 300 s (clamped); ≤ 1,000 entries per process with oldest-first eviction; entry lifetime ≤ key `expiresAt`; one extra indexed primary-key read per cache hit; one creator-user read per request when the flag is on; one ACL load per request for the user-key principal (resolved once, reused across calls in the request). No new pagination or payload surface. | Planned tests: TTL `0`, `1`, `300`, `301`→300, negative, non-numeric, float; capacity 999/1,000/1,001 eviction. | `public-text` | covered |
| `compatibility` | Both variables unset → behavior identical to today, including `UNAUTHORIZED` for header-only calls. `_sessionToken` and delegation semantics unchanged. No schema, route, event or type removal; exported helper additions only. Rollback: unset the variables and restart `mcp:serve-http`. The cache is in-memory, so there is no data to migrate or clean up. Not a bridge for the #5173 branch (see Proposed Solution A). | Planned regression: existing `http-server-auth-boundary.test.ts` passes unchanged with both flags unset. | `public-text` | covered |
| `security_scope` | Tenant/org scope comes from the key and is enforced by existing tool handlers. Authority never exceeds the key's REST ACL. Excluded: delegation key, `__mcp_server__`, session, OpenCode-bound, creator-less, dead-creator and deactivated-tenant keys. The cache stores no secret or comparison outcome for wrong secrets; HMAC seed is per process and random. Wrong-secret floods still go through the limiter. Revocation takes effect on the next request. Residual: role changes follow existing `loadAcl` caching, the same as REST. | Qualification table; planned negative tests per excluded key type. | `public-text` | covered |
| `verification_map` | Every requirement above maps to a planned verifier below. | Verification Map. | `public-text` | covered |

## Verification Map

| Requirement | Boundary | Verifier (planned) | Expected observation | Visibility |
| --- | --- | --- | --- | --- |
| Flag off: header-only call still rejected | `compatibility` | `lib/__tests__/http-server-auth-boundary.test.ts` (existing, unchanged) | `UNAUTHORIZED`, tool handler not executed | `public-test/code` |
| Flag on: qualifying user key calls a permitted tool without `_sessionToken` | `runtime_trace` | `lib/__tests__/http-server-user-key-principal.test.ts` (real `node:http` server + MCP SDK client) | tool executes with the key's tenant/org/user; audit row `principal: 'api_key'` | `public-test/code` |
| Flag on: qualifying key denied a tool outside its ACL | `security_scope` | same file | `Insufficient permissions`, handler not executed | `public-test/code` |
| Flag on: delegation key, `__mcp_server__`, session key, OpenCode-bound key, creator-less key each still rejected | `security_scope` | same file, one case per key type | `UNAUTHORIZED` | `public-test/code` |
| Flag on: deleted creator / creator in another tenant / org-scoped key with creator in another org rejected | `security_scope` | same file | `UNAUTHORIZED` | `public-test/code` |
| `_sessionToken` path unchanged when the flag is on | `compatibility` | same file | valid token → session principal; foreign token without delegation → `SESSION_EXPIRED` | `public-test/code` |
| Mutation mode `deny` / `approval` still applies to the user-key principal | `security_scope` | same file | `MUTATION_REQUIRES_APPROVAL` / pending action owned by the key's creator | `public-test/code` |
| Cache hit skips bcrypt | `boundedness` | `lib/__tests__/http-api-key-auth.cache.test.ts` (spy on `findApiKeyBySecret` / `verifyApiKey`) | second request within TTL performs zero verifications | `public-test/code` |
| Revoked / rotated / expired key with a cached entry rejected on the next request | `authority_ownership` | same file | `401`, entry dropped | `public-test/code` |
| Deactivated tenant with a cached entry rejected | `security_scope` | same file | `401` | `public-test/code` |
| Miss and throttle never cached | `security_scope` | same file | wrong secret verified every time; `ApiKeyVerificationRateLimitError` → `429`, next request verifies again | `public-test/code` |
| TTL parsing and clamp; capacity eviction | `boundedness` | same file | values per boundedness row; 1,001st entry evicts the oldest | `public-test/code` |
| Raw secret never stored or logged | `transformation_order` | same file (inspect cache keys) + logger spy | only base64url HMAC digests as keys; no secret in log calls | `public-test/code` |
| End-to-end with a real MCP client against a local app | `runtime_trace` | manual: create a personal key in the backend, connect an HTTP MCP client, list and call a read tool, revoke the key, call again | call succeeds, then `401` after revocation | `public-text` |

## Migration & Backward Compatibility

Additive only. With both variables unset nothing changes, so there is no migration and no upgrade action. Operators who enable the user-key principal should document for their users that personal keys grant MCP clients the key's full REST ACL, and that revoking the key in the backend cuts access on the next request. The change adds two optional environment variables (contract category: configuration, additive), adds exported helpers, and removes or renames nothing. A dated `BACKWARD_COMPATIBILITY.md` note is not required; an `UPGRADE_NOTES.md` entry is optional and will be added if maintainers prefer.

## Implementation Plan

1. Qualification helper + creator-liveness check + `allowUserKeyPrincipal` wiring in `http-server.ts`; startup log line.
2. Bounded success cache in `http-api-key-auth.ts` (or the shared location chosen in Q2).
3. Tests per Verification Map; existing boundary test kept unchanged.
4. Docs: `mcp.mdx` (new "Personal API keys on `mcp:serve-http`" subsection), `packages/ai-assistant/AGENTS.md` two-tier auth table, `.env.example` + create-app template sync.

Implementation starts only after this spec is merged and a claim issue is open, per the repository's contribution flow.

## Risks & Impact Review

| Scenario | Severity | Area | Mitigation | Residual risk |
| --- | --- | --- | --- | --- |
| Operator enables the flag and a leaked personal key is used through MCP | Medium | Auth | Same blast radius as the key on REST today; default off; revocation applies on the next request; per-tool features, exposure and mutation mode still apply | A leaked key is a leaked key, on REST or MCP |
| A chat/OpenCode turn reaches the user-key path | High | AI chat | Delegation key, `__mcp_server__`, session and OpenCode-bound keys never qualify; tool args cannot select the transport key | None identified; covered by negative tests |
| Stale authorization from the cache | Medium | Auth cache | Live-row recheck on every hit; tenant and creator checked per request; TTL ≤ 300 s; success-only | Role-grant changes follow existing `loadAcl` caching (same as REST) |
| Cache memory growth | Low | MCP process | ≤ 1,000 small entries; oldest-first eviction | None |
| Multi-replica deployments still see bcrypt per replica | Low | Performance | Expected; each replica verifies once per TTL | Bursts after restarts until warm |
| Maintainers consider any MCP header-only path in conflict with the #5173 Emergency Security Exception | Medium | Governance | Explained under Proposed Solution A; raised explicitly as Q1 | Spec may be revised or narrowed per review |

## Open Questions for Maintainers

1. **Opt-in granularity: env flag or per-key ACL feature?** This draft uses a deployment-wide env flag (`OM_MCP_HTTP_ALLOW_USER_API_KEYS`). The alternative is a new additive ACL feature (for example `ai_assistant.mcp_http.key_principal`) that a key's roles must hold, so admins opt in per key and per role, with no env switch or with the env flag as a master switch. Which do you prefer? Also: do you agree this is a distinct principal and not a revival of the #5173 fallback?
2. **Cache location: MCP-only or shared `api_keys` verification cache?** This draft keeps a small cache local to MCP HTTP transport auth. The application path already has `getSharedApiKeyAuthCache` (`OM_API_KEY_AUTH_TTL_MS`). Would you rather extract a shared "verified key" cache in `api_keys`/`shared` that both paths use, so there is one TTL and one invalidation story?
3. **Default:** both settings are default-off. Should the cache instead default on with a small TTL, for parity with the REST path's 30 s default? Should the user-key principal stay strictly opt-in?

## Final Compliance Report

- Tenant/organization scoping: enforced from the key scope; creator tenant/org parity matches REST. No cross-tenant path.
- RBAC: per-tool `requiredFeatures` with wildcard-aware matching via the existing `executeTool`; no raw feature-array checks.
- Encryption: key re-reads use `findOneWithDecryption`.
- Secrets: no secret logged or persisted; cache keyed by per-process HMAC.
- Module boundaries: changes stay in `ai-assistant`, using existing `api_keys`/`auth` service exports. No ORM relationships added.
- Backward compatibility: additive configuration only; default-off; no contract-surface removal.
- Generated files, migrations, i18n: none (log lines are internal, not user-facing).
- MCP server stays stateless per request; no MCP server instance is cached.

## Changelog

- 2026-12-04: Initial draft (spec-only PR) with open questions on opt-in granularity, cache location and defaults.
