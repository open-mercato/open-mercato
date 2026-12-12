# External Data Sources & Query/Action Catalog

Extends: .ai/specs/implemented/SPEC-045-2026-02-24-integration-marketplace.md
Extends: .ai/specs/implemented/SPEC-045b-data-sync-hub.md
Extends: .ai/specs/implemented/2026-05-29-integrations-credentials-encryption-fail-closed.md

## 📝 TLDR

Operations, support, and engineering teams adopting Open Mercato alongside an existing ERP, bespoke application database, or SaaS stack currently have no way to query external systems on demand or expose governed business actions without first writing a custom module or importing data into OM entities via `data_sync`. This specification proposes a new OSS `data_sources` module that adds tenant-scoped **PostgreSQL, REST/OpenAPI, GraphQL, and remote MCP** connections (backed by existing `integrations` credentials and logging), schema/tool introspection, a parameterized Query & Action Playground with an embedded **Open Mercato AI Assistant Query Writer & Guided Setup** (so non-experts can connect sources and generate typed queries/actions from plain language without knowing SQL, REST, GraphQL, or schema details), per-operation RBAC and execution history, and zero-coupling reuse of the same named operation across **OM screens, Workflows, AI Agents, and Open Mercato's own MCP server** — while routing OM-native mutations through `CommandBus` to preserve domain rules and undoability.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|----------|-----------------|-----|----------|
| Q1 | Should External Data Sources, OM Screen Embedding, and Workflows/AI/MCP Consumers ship as one phased module spec (`data_sources`) or split into 3 separate specs (Core Sources+Catalog, Screen Embedding, Workflows/AI/MCP Consumers)? | One cohesive module (`data_sources`) delivered in 4 independently shippable phases (Phase 1: Sources [PostgreSQL, REST/OpenAPI, GraphQL, MCP] + Introspection + Read Queries + AI Query Writer; Phase 2: Actions + Versioning + History; Phase 3: Screen Embedding; Phase 4: Workflows + AI Agent & OM MCP Server consumers). | Keeps the end-to-end "connect → draft with AI → query → use on screen/workflow/agent/MCP" contract coherent in one spec; however, the fresh-context scope-cohesion review returned `SPLIT` because Phases 3 (Screen Embedding) and 4 (Workflows/AI/MCP Consumers) are independently deployable over the single `/execute` seam. Confirm whether to keep as one phased spec or split Phases 3–4 into follow-up specs before implementation. | ⚠ NEEDS HUMAN CONFIRMATION |
| Q2 | Should `data_sources` live in `packages/core/src/modules/data_sources/` (OSS core module) or in a dedicated workspace package `packages/data-sources/` (like `packages/webhooks`), and are the required connector dependencies (`pg@8.23.0`, `@modelcontextprotocol/sdk@^1.32.0`, and new production dep `graphql`) approved? | `packages/core/src/modules/data_sources/` (OSS), colocated with `integrations` and `data_sync`, reusing `ajv` already in `packages/core`, workspace `pg@8.23.0` + `@modelcontextprotocol/sdk@^1.32.0`, and adding `graphql` for AST-level read/mutation separation and depth/alias limits. | Matches `integrations` and `data_sync` placement without new workspace package plumbing; however, adding `pg`, `@modelcontextprotocol/sdk`, and a net-new production dependency `graphql` to `packages/core/package.json` vs isolating them in `packages/data-sources/` is a package-boundary and production-dependency decision (`AGENTS.md` Ask First). | ⚠ NEEDS HUMAN CONFIRMATION |
| Q3 | How should private-network / VPC targets (on-prem ERP Postgres, internal REST/GraphQL/MCP servers) be handled relative to SSRF protection? | Fail-closed (public routable IPs only by default) via DNS-pinned validation, unlocked only for operator-configured `OM_DATA_SOURCES_ALLOW_PRIVATE_HOSTS` (exact host, `.suffix`, or CIDR env allowlist — never tenant-editable in UI). | Preserves multi-tenant cloud SSRF security by default while enabling self-hosted / VPC deployments to reach internal ERP hosts explicitly. | reversible |
| Q4 | Should external data sources (PostgreSQL, REST, GraphQL, MCP) permit write/mutating operations by default? | No — all sources default to `allowWrites: false`. PostgreSQL queries run in `SET TRANSACTION READ ONLY`; GraphQL queries require AST `operation === 'query'` (rejecting `mutation`/`subscription`); MCP queries allow only resources or tools explicitly annotated `readOnlyHint === true` (omitted `readOnlyHint` is conservatively treated as mutating). Writes require `allowWrites: true` + `kind = 'action'` + `data_sources.actions.execute` + confirmation/approval. | Prevents accidental or prompt-injected writes against external production ERPs and MCP servers. | reversible |
| Q5 | Which OpenAPI formats and MCP transports should Phase 1 support? | OpenAPI 3.0 / 3.1 JSON (paste or SSRF-safe HTTPS fetch) with local `$ref` resolver + `ajv` (YAML deferred until `yaml` dep is approved); GraphQL standard `__schema` introspection (with optional SDL/JSON paste fallback when `__schema` is disabled); remote MCP over `StreamableHTTPClientTransport` (preferred) + legacy `SSEClientTransport` (NEVER `StdioClientTransport` for tenant-configured sources). | Delivers full REST, GraphQL, and remote MCP introspection while eliminating local-command RCE risk (`stdio`) and extra YAML dependencies. | reversible |
| Q6 | How should per-operation execution permissions work without relying on mutable role names? | Two-layer gating: coarse immutable ACL features in `acl.ts` (`data_sources.*`) plus optional per-operation `requiredFeatures: string[]` (immutable feature IDs) and optional `allowedRoleIds: string[]` (immutable `auth:role` UUIDs, matching `dashboards:dashboard_role_widgets`). | Complies with `AGENTS.md` (never gate on mutable role names) while allowing admins to grant Support a specific action (e.g. "Retry Order Export") at runtime without a code deploy. | reversible |
| Q7 | How does this spec relate to the unimplemented draft specs `2026-03-29-integration-projects.md` and `2026-03-29-integration-commands-events.md` (`SPEC-045j`)? | Orthogonal and additive — reuses shipped `integrationCredentialsService`, `integrationLogService`, and additive `IntegrationCategory`/`IntegrationHubId`; does not depend on or supersede either unimplemented draft. | Ships immediately against existing production primitives without blocking on unrelated draft architectures. | reversible |
| Q8 | How should the AI Query Writer & Setup Assistant handle credentials and unsaved editor drafts? | Reuses existing Open Mercato `<AiChat>` (`@open-mercato/ui/ai`) + `defineAiAgent('data_sources.query_assistant')` with `resolvePageContext` (ACL-verified schema snapshot) and custom `uiParts` (`data_sources:operation-draft-card`, `data_sources:source-config-draft-card`). Credentials NEVER pass through LLM chat or `AiPendingAction` — AI pre-fills only non-secret source config while the user enters secrets directly into the masked credentials form. | Keeps secrets strictly out of LLM prompts/logs/pending actions while giving non-technical users one-click AI authoring and guided setup. | reversible |

## 📝 Problem Statement

Companies evaluating Open Mercato rarely start from a greenfield stack. Most already run an ERP database (PostgreSQL or REST), an internal order/fulfillment app, and several SaaS services (shipping, billing, warehouse). Today Open Mercato provides two integration primitives:

1. **`integrations`** (`packages/core/src/modules/integrations/`) — static, code-registered marketplace definitions (`integration.ts`), KMS-encrypted `IntegrationCredentials`, `IntegrationState`, health probes, and `IntegrationLog`. It has no tenant-created multi-instance connection model or schema browser.
2. **`data_sync`** (`packages/core/src/modules/data_sync/`) — queue-driven batch import/export adapters (`streamImport` / `streamExport`) that materialize external rows into Open Mercato entities via `SyncMapping` and `SyncExternalIdMapping`. It explicitly forbids inline on-demand execution and always assumes data ingestion.

**What is missing:** an on-demand **read and governed-action layer** over existing external systems and OM domain commands — analogous to Retool's Resources + Query Library combined with Windmill's typed, audited script catalog — so a company can deploy Open Mercato as an operational cockpit over existing systems on day one, and migrate data into native OM modules incrementally only when doing so pays off.

Without this capability, teams must either build custom provider packages + sync pipelines just to display "Open ERP Orders" on a Customer detail page, or give support staff direct access to raw admin panels/API scripts (like Postman/psql) to run routine actions such as "Retry Order Export" without RBAC, input validation, or audit trails.

## 📝 Prior spec drift

Comparison of related implemented specs against current code on `main`:

- `.ai/specs/implemented/SPEC-045-2026-02-24-integration-marketplace.md` §Categories: lists `'notification'` as a category, whereas `packages/shared/src/modules/integrations/types.ts` defines `IntegrationCategory = 'payment' | 'shipping' | 'data_sync' | 'communication' | 'webhook' | 'storage' | 'other'` (typed as `IntegrationCategory | string` on `IntegrationDefinition`). This spec uses the code's actual type contract and adds `'data_source'` / `'external_data_sources'` additively.
- `packages/core/src/modules/integrations/AGENTS.md` vs `packages/core/src/modules/integrations/api/logs/route.ts`: `AGENTS.md` states `integrations.view` covers reading logs, whereas the live route enforces `requireFeatures: ['integrations.manage']`. This spec does not alter `integrations` routes and defines its own `data_sources.executions.view` ACL for execution history.
- `.ai/specs/2026-03-29-integration-projects.md` and `.ai/specs/2026-03-29-integration-commands-events.md` (`SPEC-045j`): remain unimplemented drafts (`IntegrationProject`, `IntegrationGateway`, `commands/*.ts` do not exist in code). This spec stays cleanly orthogonal to both.

## 📝 Proposed Solution

Introduce a cohesive OSS module `data_sources` (`packages/core/src/modules/data_sources/`) built around four first-class concepts:

1. **External Data Sources (PostgreSQL, REST/OpenAPI, GraphQL, Remote MCP)** — tenant/org-scoped connection records storing secrets strictly in `integrations`'s existing `integrationCredentialsService` (under namespaced `data_source:<sourceId>` IDs with fail-closed KMS encryption, secret masking, and anti-exfiltration destination checks), supporting one-click connection tests and cached schema/capability introspection:
   - **PostgreSQL**: `information_schema` tables, views, columns, and primary keys.
   - **REST / OpenAPI**: OpenAPI 3.0/3.1 JSON paths, HTTP methods, parameters, and response schemas.
   - **GraphQL**: Standard `__schema` introspection (types, `queryType` / `mutationType` root fields, input args, return shapes) with manual SDL/JSON paste fallback when endpoints disable introspection.
   - **Remote MCP**: Streamable HTTP (preferred) and legacy SSE MCP servers introspected via `tools/list`, `resources/list`, and `resources/templates/list` — wrapping raw MCP tools/resources into governed, RBAC-scoped OM queries and actions.
2. **Query & Action Catalog** — versioned, named operations classified as either **`query`** (read-only, cacheable, safe for inline UI rendering and agent reads) or **`action`** (mutating, confirmation/approval-gated, audited). Each operation declares an explicit JSON Schema for inputs and outputs, executes against either an **External Data Source** (parameterized SQL, templated REST call, typed GraphQL operation, or MCP tool/resource call) or an **Open Mercato Domain Command** (`CommandBus` — preserving order, payment, inventory, optimistic-lock, and undo rules), and records every run in an immutable `DataOperationExecution` history.
3. **AI-Assisted Query Writer & Guided Setup (Existing Open Mercato AI Assistant)** — embeds `<AiChat>` (`@open-mercato/ui/ai`) backed by a dedicated `data_sources.query_assistant` agent (`ai-agents.ts`) in both the Data Source Setup drawer and the Query & Action Playground. Users describe what they want in plain language (e.g., *"Connect our Shopify GraphQL store"* or *"Show open orders over 5,000 EUR for this customer with shipment tracking"*); the assistant inspects the ACL-scoped introspected schema snapshot, drafts parameterized SQL / REST / GraphQL / MCP definitions + explicit Input/Output JSON Schemas, verifies read queries via live preview, and emits one-click **Apply to Editor** / **Apply to Setup Form** cards (`uiParts`) — never asking for or handling raw secrets in chat.
4. **Write-Once, Reuse-Everywhere Consumers** — the same published catalog operation can be consumed without duplication in four places through Open Mercato's native decoupled extension seams:
   - **OM Screens**: a reusable parameterized Dashboard Widget (`data_sources.saved_query_widget`) and UMES Detail Page injection bindings (`detail:<module>.<entity>:tabs`, `:sidebar`, `:header-actions`, `:status-badges`) that auto-bind record fields (e.g., `customerId`, `externalCode`) to operation parameters.
   - **Workflows**: via `EXECUTE_FUNCTION` DI handlers (`workflowFunction:data_sources.run_query` / `run_action`), `CALL_API` OpenAPI endpoint picker, and an optional-peer `RUN_CATALOG_OPERATION` activity type with typed `outputContract`.
   - **AI Agents**: via a static 4-tool pack (`data_sources.list_operations`, `data_sources.describe_operation`, `data_sources.run_query`, `data_sources.run_action`) in `ai-tools.ts`, where `run_action` carries `isMutation: true` so the existing `prepareMutation()` approval contract always gates agent-triggered mutations.
   - **Open Mercato MCP Server**: the same read/write catalog tools are exposed on OM's existing MCP server (`mcp: { expose: true, approvalMode: 'queue' }` for `run_action`), allowing external MCP clients (Claude Desktop, Cursor, internal agents) to invoke tenant-approved business queries and approval-queued actions under OM RBAC and audit logging.

### Market-Leader Benchmark & Tradeoffs

| Capability | Retool (Resources + Query Library) | Appsmith / ToolJet | Windmill | Open Mercato `data_sources` (Proposed) |
|---|---|---|---|---|
| Centralized connections & secrets | Org-scoped Resources, server-side execution | Workspace datasources | Strongly typed workspace Resources | Reuses OM `integrationCredentialsService` (KMS fail-closed, per-tenant/org isolation) |
| Query & action reuse | Central Query Library with versions across apps | App-local / JS Objects (limited cross-app sharing) | Every script is a reusable typed function | Unified Query + Approved Business Action catalog shared by UI, Workflows, and AI Agents |
| Input/output typing | Mustache `{{}}` + dynamic JS | Mustache `{{}}` + `this.params` | Strict JSON Schema + auto-generated forms | Explicit JSON Schema (validated via `ajv`) + auto-generated Playground/Action forms |
| Connector & protocol breadth | SQL, REST, GraphQL | SQL, REST, GraphQL | SQL, HTTP, custom scripts | PostgreSQL, REST/OpenAPI, **GraphQL**, and **Remote MCP** (plus OM `CommandBus`) |
| Schema-aware AI query writer | Retool AI Assist (proprietary) | Appsmith AI (basic) | Windmill AI script gen | Reuses existing Open Mercato `<AiChat>` + `defineAiAgent` with ACL-scoped schema hydration, one-click `uiParts` apply cards, and zero secret exposure |
| External MCP exposure | None / manual | None | Partial | Native two-way MCP: connect external remote MCP servers as governed sources AND expose OM catalog operations through OM's existing MCP server (`approvalMode: 'queue'`) |
| Execution history & audit | Debugger + Enterprise audit logs | Editor debugger | Immutable job log with actor, inputs, duration | First-class `DataOperationExecution` + linked `ActionLog` for OM commands |
| **Complexity intentionally skipped** | Full drag-and-drop canvas app builder & client-side arbitrary JS sandbox | Custom widget canvas & client JS runtime | Multi-language worker sandboxes (Python/Go/Rust/Bash) | Reuses OM's native `DataTable`, `CrudForm`, Dashboard widgets, UMES `InjectionSpot`, and `CommandBus` — zero arbitrary user-JS execution on server or client |

### Alternatives Considered

- **Extending `data_sync` directly** — rejected. `data_sync` is architected around asynchronous queued batch streaming (`streamImport`/`streamExport`), overlap locks, cursors, and local entity materialization (`SyncExternalIdMapping`). Mixing low-latency synchronous read queries and interactive business actions into `data_sync` would conflate two distinct execution models and bloat its worker/cursor state machine.
- **Building a full Retool-style visual page builder** — rejected for MVP. Open Mercato already has dashboards, `DataTable`, `CrudForm`, and UMES detail-page injection spots. Binding catalog operations directly into existing OM screens delivers 80% of the operational cockpit value at a fraction of the complexity and stays 100% compliant with OM's Design System.
- **Direct ORM/SQL writes to OM tables from catalog actions** — rejected. Bypassing `CommandBus` would skip validation, optimistic locking, tenant encryption, RBAC, events, and undo logs. All OM-native mutations MUST execute through `commandBus.execute()` (or `POST /api/*` domain routes).

## 📝 Delta

### Capability: external-data-sources

#### ADDED Requirement: Tenant-scoped external data source management
The system SHALL allow authorized tenant users to create, configure, test, disable, and delete named external data sources of type `postgres`, `rest_openapi`, `graphql`, and `mcp` scoped to `(tenant_id, organization_id)`, with credentials stored exclusively via `integrationCredentialsService` under KMS fail-closed encryption.

##### Scenario: Create and test a PostgreSQL data source
- WHEN a user with `data_sources.manage` and `data_sources.credentials.manage` creates a `postgres` data source with valid host, port, database, SSL mode, and credentials and invokes connection test
- THEN the system validates the target host against SSRF rules, executes a read-only probe (`SELECT 1`) within the configured timeout, persists `lastHealthStatus = 'healthy'` and latency, and never returns raw secret fields in any API response.

##### Scenario: SSRF rejection for disallowed private host
- WHEN a user configures a `postgres` or `rest_openapi` data source targeting a loopback, link-local, metadata (`169.254.169.254`), or RFC-1918 IP not present in `OM_DATA_SOURCES_ALLOW_PRIVATE_HOSTS`
- THEN the system rejects both save/test and runtime execution with HTTP `422` (`DATA_SOURCE_HOST_BLOCKED`) without opening an outbound socket.

##### Scenario: Destination change invalidates masked secrets
- WHEN a user updates a data source's `host`, `port`, `baseUrl`, or `sslMode` in `config_json` while stored credentials exist (or submits masked placeholder secret values `__om_secret_unchanged__` alongside a changed destination)
- THEN the system refuses the update with HTTP `422` (`MASKED_SECRET_DESTINATION_CHANGED`) unless stored credentials are explicitly erased or atomically rotated by a caller with `data_sources.credentials.manage`, and runtime connectors additionally verify that the destination bound inside the credentials envelope matches `source.configJson` before opening any outbound socket.

#### ADDED Requirement: External schema, GraphQL, and MCP capability introspection
The system SHALL introspect PostgreSQL schemas (`information_schema` tables, views, columns, primary keys within configured schema allowlist), OpenAPI 3.0/3.1 JSON documents (paths, HTTP methods, parameters, request/response schemas), GraphQL endpoints (`__schema` query with optional uploaded introspection JSON fallback), and remote MCP servers (`tools/list`, `resources/list`, `resources/templates/list`), caching bounded metadata (`<= 2 MiB`) per data source.

##### Scenario: Introspect PostgreSQL tables and columns
- WHEN a user triggers introspection on a healthy `postgres` data source
- THEN the system queries `information_schema.tables` and `information_schema.columns` using a read-only transaction with a hard timeout and returns a browsable tree of schemas, tables/views, and typed columns.

##### Scenario: Introspect OpenAPI 3.x JSON specification
- WHEN a user provides an OpenAPI 3.0/3.1 JSON spec URL (passing SSRF checks) or uploads a JSON document for a `rest_openapi` data source
- THEN the system resolves local `#/$defs` / `#/components/*` JSON pointers, extracts operations (method, path, summary, parameter schemas, response schemas), and stores the bounded snapshot (`<= 2 MiB`) for use in the Query & Action Playground.

##### Scenario: Introspect GraphQL schema and enforce query vs mutation separation
- WHEN a user introspects a `graphql` data source and runs a `kind = 'query'` operation containing a `mutation` or `subscription` document (or exceeding configured AST depth/alias limits)
- THEN introspection caches root query/mutation fields and input types, and execution rejects any non-`query` AST operation or over-limit document with HTTP `422` (`GRAPHQL_OPERATION_NOT_PERMITTED`) before opening an outbound request.

##### Scenario: Introspect remote MCP server and classify read vs mutating tools
- WHEN a user introspects a remote Streamable HTTP or SSE `mcp` data source
- THEN the system connects through `safeOutboundRequest`-wrapped MCP transport (rejecting `stdio` and blocked private hosts), lists `tools`, `resources`, and `resourceTemplates`, and treats any MCP tool whose `annotations.readOnlyHint` is not explicitly `true` as mutating (`action`-only, requiring `allowWrites = true` and confirmation).

### Capability: data-operation-catalog

#### ADDED Requirement: Parameterized queries and approved business actions with explicit schemas and versioning
The system SHALL allow authorized builders to author, preview, publish, version, and roll back named `query` (read-only) and `action` (mutating) operations with explicit JSON Schema input and output contracts.

##### Scenario: Parameterized PostgreSQL query preview and publish
- WHEN a builder defines a `query` with named parameters (`:customerCode`, `:limit`), declares their JSON Schema types, previews it in the Playground, and publishes version `1`
- THEN the system compiles named parameters strictly to positional PostgreSQL bind parameters (`$1`, `$2`), executes inside `SET TRANSACTION READ ONLY` with row/byte/timeout caps, validates the response against `outputSchemaJson` (when declared), and stores an immutable `DataOperationVersion` snapshot.

##### Scenario: Reject write statement in a read-only query or read-only source
- WHEN a builder attempts to save or execute a `kind = 'query'` containing `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `TRUNCATE`, `COPY`, `GRANT`, or multi-statement SQL (`;`) — or attempts a write `action` against a source where `allowWrites = false`
- THEN the system rejects execution with HTTP `422` (`WRITE_NOT_PERMITTED`) before sending the statement to PostgreSQL (and PostgreSQL additionally enforces `SET TRANSACTION READ ONLY` as defense-in-depth).

##### Scenario: Execute an approved OM-native business action via CommandBus
- WHEN a support user with permission to run `"retry-order-export"` (an `om_command` action bound to a code-declared safe command) submits validated parameters and confirms execution
- THEN the system validates input via `ajv`, verifies wildcard-aware `hasAllFeatures` against both the safe command's declared `requiredFeatures` and the operation's `requiredFeatures`/`allowedRoleIds`, invokes `commandBus.execute(commandId, { input, ctx })` with caller scope and `auditCorrelation`, records a `DataOperationExecution` linked to the resulting `ActionLog.id`, and returns the typed output plus `undoToken` when the underlying command is undoable.

##### Scenario: Roll back a published operation to a prior immutable version
- WHEN a builder with manage permission invokes rollback on an operation from `publishedVersion = 3` to `targetVersion = 1` with a matching `If-Unmodified-Since` header
- THEN the system updates `publishedVersion` to `1` without mutating or deleting immutable `DataOperationVersion` snapshots, invalidates the operation's DI cache tag, and returns an `undoToken` to restore version `3`.

#### ADDED Requirement: AI-assisted query writing and guided connection setup via Open Mercato AI Assistant
The system SHALL embed Open Mercato's existing `<AiChat>` assistant (`data_sources.query_assistant`) in the Data Source Setup drawer and Query & Action Playground so users without SQL, REST, GraphQL, MCP, or JSON Schema expertise can generate parameterized operations, input/output schemas, and non-secret connection setups from natural language.

##### Scenario: Generate and preview a parameterized query from natural language
- WHEN a builder opens the Playground on an introspected source and asks the embedded AI Assistant *"Show open customer orders over a minimum amount with shipment tracking"*
- THEN the assistant reads the ACL-verified introspected schema snapshot via `resolvePageContext` / `data_sources.get_schema_snapshot`, generates a parameterized query + explicit JSON Schema inputs/outputs, optionally runs a read-only preview (`data_sources.preview_draft_query`) to verify column names and syntax, and renders a `data_sources:operation-draft-card` with a one-click **Apply to Editor** action.

##### Scenario: Guided connection setup without exposing secrets to the LLM
- WHEN a user asks the AI Assistant to set up a new PostgreSQL, REST/OpenAPI, GraphQL, or remote MCP data source
- THEN the assistant proposes only non-secret configuration fields via `data_sources:source-config-draft-card` (pre-filling the setup form on click) and instructs the user to enter passwords/tokens directly in the masked OM credentials form — never accepting or persisting raw secrets in chat messages or `AiPendingAction` arguments.

##### Scenario: AI Assistant unavailable or unauthorized degrades gracefully
- WHEN the AI Assistant module is unconfigured or the user lacks `ai_assistant.view`
- THEN the Playground and Data Sources pages hide the AI assistant panel cleanly (`useAiAssistantAvailable()`) and remain 100% functional manually.

#### ADDED Requirement: Per-operation authorization and immutable execution history
The system SHALL enforce both module ACLs and per-operation authorization (`requiredFeatures` and/or immutable `allowedRoleIds`) on every execution across all channels, and persist an immutable execution log for every attempt.

##### Scenario: Unauthorized user denied execution
- WHEN a user who lacks either the module execute ACL (`data_sources.queries.execute` / `data_sources.actions.execute`) or the operation's `requiredFeatures` / `allowedRoleIds` attempts to execute an operation via UI, API, Workflow, or AI Agent
- THEN the system returns HTTP `403`, executes no external request or command, and records a `status = 'denied'` `DataOperationExecution` audit row.

### Capability: data-operation-consumers

#### ADDED Requirement: Embed saved queries and actions on Open Mercato screens
The system SHALL allow published catalog operations to be rendered on Dashboards via a reusable parameterized widget and injected into OM record detail pages via UMES `InjectionSpot` bindings with automatic record-context parameter mapping.

##### Scenario: Render external ERP orders on a Customer detail tab
- WHEN a tenant binds the published query `"open-customer-orders"` to `detail:customers.company:tabs` with parameter mapping `customerCode = {{record.externalCode}}` and a permitted user opens that Company detail page
- THEN the injected tab executes the query server-side via `/api/data_sources/operations/[id]/execute` and renders the returned rows in an OM `DataTable` without importing those rows into OM database tables; when a host page has zero authorized bindings for a spot, no empty tab/wrapper is mounted.

#### ADDED Requirement: Reuse catalog operations in Workflows, AI Agents, and Open Mercato's MCP Server
The system SHALL expose published operations to Workflows (via `EXECUTE_FUNCTION` DI handlers registered with `registerWorkflowFunctions`, `CALL_API` OpenAPI routes, and optional `RUN_CATALOG_OPERATION` activity type), to AI Agents (via static `ai-tools.ts` tools where mutating actions are gated by `prepareMutation()`), and to external MCP clients through Open Mercato's existing MCP server (`mcp: { expose: true, approvalMode: 'queue' }`).

##### Scenario: Workflow executes a catalog operation with principal validation and dry-run safety
- WHEN a workflow step invokes `workflowFunction:data_sources.run_query` or `workflowFunction:data_sources.run_action`
- THEN the handler resolves the workflow principal (initiating `userId` or workflow definition grant, failing closed with `403` when neither exists), verifies caller features and per-operation `requiredFeatures`/`allowedRoleIds`, refuses live execution during workflow dry runs (`isDryRunInstance` returns a structured `wouldRun` plan for actions), and records a `consumer_channel = 'workflow'` execution log.

##### Scenario: AI Agent invokes a mutating catalog action
- WHEN an AI agent calls `data_sources.run_action` for `"retry-order-export"`
- THEN the AI framework intercepts the call through `prepareMutation()` (because `isMutation: true`), displays a `mutation-preview-card` to the user with the action name, target, and validated parameters, and executes the action only after explicit human confirmation under the caller's RBAC scope.

##### Scenario: External MCP client invokes an approved catalog action under approval mode
- WHEN an authenticated external MCP client calls `data_sources.run_action` on Open Mercato's MCP server while `OM_MCP_MUTATION_MODE=approval`
- THEN Open Mercato's existing `resolveMutationGate()` queues an `AiPendingAction` (`approvalMode: 'queue'`) and returns `{ status: 'pending_approval', pendingActionId, approvalPath }` without executing the mutation until a human approves it, while internal drafting tools (`propose_operation_draft`, `propose_source_config`) remain hidden (`mcp: { expose: false }`).

## 📝 Architecture

### High-Level Component Flow

```mermaid
flowchart LR
    classDef existing fill:#e5e7eb,color:#111,stroke:#9ca3af
    classDef newComp fill:#2f6feb,color:#fff,stroke:#1b4fb0
    classDef planned fill:#fffbeb,color:#78350f,stroke:#d97706,stroke-dasharray:4 4

    subgraph Consumers["Consumers (Zero Direct Coupling)"]
        UI["OM Screens: Dashboards & UMES Detail Spots [Existing]"]:::existing
        WF["Workflows Engine [Existing]"]:::existing
        AI["AI Assistant & prepareMutation [Existing]"]:::existing
        OMMCP["Open Mercato MCP Server [Existing]"]:::existing
    end

    subgraph Module["packages/core/src/modules/data_sources [New]"]
        API["REST API + CRUD Routes [New]"]:::newComp
        CAT["DataOperationService & Bindings [New]"]:::newComp
        EXEC["DataOperationExecutor (ACL + Ajv + Limits + Audit) [New]"]:::newComp
        INTRO["Schema, OpenAPI, GraphQL & MCP Introspector [New]"]:::newComp
        AIW["Query & Setup AI Assistant (AiChat + uiParts) [New]"]:::newComp
        PG["PostgresConnector (pg + READ ONLY + $N binds) [New]"]:::newComp
        HTTP["RestOpenApiConnector (Hardened HTTP + SSRF) [New]"]:::newComp
        GQL["GraphqlConnector (graphql AST + depth/alias caps) [New]"]:::newComp
        MCP["McpConnector (StreamableHTTP/SSE + safeOutbound) [New]"]:::newComp
        OMCMD["OmCommandConnector (Safe Commands + CommandBus) [New]"]:::newComp
    end

    subgraph Platform["Existing OM Platform Primitives"]
        CRED["integrationCredentialsService (KMS Fail-Closed) [Existing]"]:::existing
        SSRF["@open-mercato/shared url-safety + network [Existing]"]:::existing
        CBUS["CommandBus + ActionLog [Existing]"]:::existing
        CACHE["DI Cache (@open-mercato/cache) [Existing]"]:::existing
        EVT["EventBus (createModuleEvents) [Existing]"]:::existing
    end

    UI --> API
    WF --> EXEC
    AI --> EXEC
    OMMCP --> EXEC
    AIW --> AI
    AIW --> INTRO
    AIW --> EXEC
    API --> CAT
    API --> EXEC
    API --> INTRO
    CAT --> CACHE
    EXEC --> CRED
    EXEC --> CACHE
    EXEC --> EVT
    EXEC --> PG
    EXEC --> HTTP
    EXEC --> GQL
    EXEC --> MCP
    EXEC --> OMCMD
    INTRO --> PG
    INTRO --> HTTP
    INTRO --> GQL
    INTRO --> MCP
    PG --> SSRF
    HTTP --> SSRF
    GQL --> SSRF
    MCP --> SSRF
    OMCMD --> CBUS
```

*Takeaway:* All four consumer surfaces (OM screens, Workflows, AI Agents, and Open Mercato's MCP server) — plus the embedded AI Query Writer & Setup Assistant — flow through a single `DataOperationExecutor` chokepoint that enforces tenant/org scoping, module + per-operation authorization, `ajv` schema validation, SSRF/AST/timeout/byte guardrails, and immutable execution logging, while delegating secrets to `integrationCredentialsService` and OM-native writes to `CommandBus`.

### Module Placement & DI Wiring

- **Module path**: `packages/core/src/modules/data_sources/` (module ID: `data_sources`, `requires: ['integrations']`).
- **Awilix DI registrations (`di.ts`)**:
  - `dataSourceService` — CRUD orchestration, health testing, credential reference lifecycle (`data_source:<id>`), destination-change enforcement across `config_json` and credentials, and hard-purge cleanup via standalone `eraseIntegrationCredentials(em, id, scope)` (soft-delete disables the source and retains encrypted credentials so undo works cleanly; explicit revoke or hard purge erases credentials).
  - `dataSourceIntrospector` — PostgreSQL `information_schema` & OpenAPI 3.0/3.1 JSON introspection with bounded snapshot caching.
  - `dataOperationService` — operation authoring, JSON Schema compilation check (`ajv`), immutable version creation, publish/rollback commands.
  - `dataOperationExecutor` — unified execution runtime (ACL + roleId check, parameter validation, cache lookup for read-only queries, connector dispatch, output validation/shaping, `DataOperationExecution` persistence, `data_sources.operation.executed` event emission).
  - `dataOperationBindingService` — resolves UI screen bindings by dot-normalized `spotId` / `targetEntityId` with permission filtering.
  - `workflowFunction:data_sources.run_query` & `workflowFunction:data_sources.run_action` — DI-registered functions (also registered via `registerWorkflowFunctions` for Studio picker discovery) callable by `workflows` `EXECUTE_FUNCTION` without any direct import from `workflows`. Both handlers resolve the principal via `workflows`'s definition-grant / `userId` contract via `rbacService` (failing closed when no principal/grant exists) and refuse live mutating execution during `isDryRunInstance` dry runs.
- **Integration Marketplace registration (`integration.ts`)**:
  - Registers four static catalog entries (`data_sources_postgres`, `data_sources_rest_openapi`, `data_sources_graphql`, `data_sources_mcp`) under `category: 'data_source'` and `hub: 'external_data_sources'` so external data sources are discoverable from `/backend/integrations` with their canonical credential field schemas (`IntegrationCredentialsSchema`) and link directly to `/backend/data-sources`.
  - **Fail-closed credential schema lookup & destination binding**: Because per-source credentials are stored under dynamic ID `data_source:<sourceId>` (not registered statically in `getIntegration()`), `/api/data_sources/sources/[id]/credentials` MUST resolve the masking schema explicitly from `source.connectorType` (`getIntegration('data_sources_' + source.connectorType)?.credentials`) and fail closed (`500`) if undefined — never calling `maskSecretCredentials` / `mergeMaskedSecretCredentials` with `undefined` schema. Furthermore, `save()` binds destination fields (`__boundHost`, `__boundPort`, `__boundBaseUrl`, `__boundEndpointUrl`, `__boundSslMode`) inside the encrypted credentials envelope, `data_sources.source.update` rejects changes to `host`/`port`/`baseUrl`/`endpointUrl`/`sslMode` in `config_json` while stored credentials exist (`422 MASKED_SECRET_DESTINATION_CHANGED`) unless credentials are erased or atomically rotated by a caller with `data_sources.credentials.manage`, and connectors assert envelope destination match before opening any socket.

### Connector Execution & Security Controls

#### 1. Shared Hardened Network & SSRF Layer
Extend `@open-mercato/shared/lib/url-safety.ts` additively (preserving all existing signatures) with:
- `assertSafeTcpHost(host, port, options?: { allowPrivateHosts?: readonly string[] })` — resolves DNS A/AAAA records via `dns.lookup({ all: true })`, blocks loopback/link-local/RFC-1918/metadata/reserved IPv4 & IPv6 via `@open-mercato/shared/lib/network.ts` unless the host/IP matches the operator's `OM_DATA_SOURCES_ALLOW_PRIVATE_HOSTS` env allowlist, and returns a pinned IP + `lookup` callback to eliminate DNS rebinding.
- `safeOutboundRequest(rawUrl, init, options)` — builds on `safeOutboundFetch` with per-hop manual redirect handling (`maxRedirects <= 3`), stripping `Authorization` / `Cookie` / API-key headers on cross-origin redirects, streaming response byte cap (`maxBytes`, default `2 MiB`, hard ceiling `5 MiB`), and total call `AbortSignal` deadline.

#### 2. PostgreSQL Connector (`PostgresConnector`)
- **Connection pooling & lifecycle**: bounded per-`(tenantId, organizationId, sourceId, credentialHash)` short-TTL `pg.Pool` (`max: 3`, `idleTimeoutMillis: 30_000`, `connectionTimeoutMillis: 5_000`, LRU cap of 50 active pools per process) using TLS (`sslmode` default `'require'`; `'disable'` allowed only when host is explicitly in `OM_DATA_SOURCES_ALLOW_PRIVATE_HOSTS`), `lookup` pinned via `assertSafeTcpHost`, and `application_name = 'open-mercato-data-sources'`. Pools MUST invoke graceful `pool.end()` on LRU eviction, source update/disable/delete, credential rotation, and process `SIGTERM`/`SIGINT` shutdown hooks to prevent idle connection leaks against external ERP databases.
- **Zero SQL injection**: Builders write SQL with named placeholders (`:customerCode` or `{{params.customerCode}}`). A dedicated lexical tokenizer (skipping single-quoted strings, dollar-quoted strings, line/block comments, and explicitly ignoring PostgreSQL `::type` cast operators and `:=` named-argument operators) replaces every placeholder with positional `$1..$N` bind parameters validated by `ajv` against `inputSchemaJson`. Raw string interpolation is impossible — identifier interpolation (table/column names) is disallowed in Phase 1.
- **Read-only defense in depth & row capping**:
  - Every `kind = 'query'` (and any call against `allowWrites = false`) MUST pass a single-statement lexical check rejecting multiple statements (`;` outside quotes/comments) and non-read leading tokens (only `SELECT` and `WITH ... SELECT` allowed; `EXPLAIN` excluded from general query path to avoid arbitrary plan-wrapper edge cases), AND executes inside:
    ```sql
    BEGIN TRANSACTION READ ONLY;
    SELECT set_config('statement_timeout', $1, true);
    -- parameterized query executed via PostgreSQL server-side portal/cursor (DECLARE / FETCH (maxRows + 1))
    COMMIT;
    ```
  - Using a transaction-scoped cursor (`DECLARE om_cur NO SCROLL CURSOR FOR <sql>` + `FETCH <maxRows + 1> FROM om_cur`, or `pg-cursor`) avoids rewriting user SQL in a `SELECT * FROM (...) LIMIT N` wrapper (which breaks duplicate column names like `SELECT a.id, b.id`).
  - Write `kind = 'action'` on `allowWrites = true` sources runs inside `BEGIN; SELECT set_config('statement_timeout', $1, true); ... COMMIT;` (single statement only; `DROP`/`TRUNCATE`/`ALTER`/`GRANT`/`CREATE`/`COPY` blocked by default unless explicitly allowlisted at the environment level).
- **Row & payload caps**: Default `maxRows = 500` (hard ceiling `2_000`), `timeoutMs = 10_000` (hard ceiling `30_000`), `maxBytes = 2_097_152` (2 MiB). Truncation returns `truncated: true` metadata.

#### 3. REST / OpenAPI Connector (`RestOpenApiConnector`)
- **Auth schemes** (stored in `integrationCredentialsService` as secret fields): `none`, `bearer_token`, `api_key_header`, `api_key_query`, `basic_auth`, and existing OM OAuth2 grant reference (never raw tokens in `configJson`).
- **Path & parameter binding**: Path params are strictly RFC-3986 `encodeURIComponent`-encoded and validated against path traversal (`..`, `/`, `%2f`); query params use `URLSearchParams`; headers reject CR/LF injection (`\r`, `\n`) and block overriding host/hop-by-hop headers (`Host`, `Connection`, `Transfer-Encoding`, `Content-Length`); `config_json.defaultHeaders` explicitly rejects sensitive/auth header names (`Authorization`, `Proxy-Authorization`, `Cookie`, `X-Api-Key`, `*Token*`, `*Secret*`) at Zod validation time so secrets cannot be stored unencrypted in `config_json`; JSON body templates bind typed values via JSON Pointer / object traversal (never raw string concatenation into JSON text).
- **OpenAPI 3.0/3.1 JSON introspection**: Parses `paths`, `servers`, `components.schemas`, `components.parameters`, and `securitySchemes` in pure TypeScript with local `#/...` `$ref` resolution (cycle-guarded, depth `<= 12`, max spec size `2 MiB`). No external network fetches during `$ref` resolution (SSRF-safe).
- **Response extraction**: Optional dot/pointer `responsePath` (e.g. `data.orders`) extracts the array/object for UI tables and validates against `outputSchemaJson` when configured.

#### 4. GraphQL Connector (`GraphqlConnector`)
- **Transport & Auth**: Sends JSON `POST` requests over `safeOutboundRequest` (DNS-pinned SSRF guard, cross-origin auth-header stripping on redirect, streaming `2 MiB` byte cap, `timeoutMs` abort). Supports `none`, `bearer_token`, `api_key_header`, `basic_auth`, and OM OAuth2 grants via `integrationCredentialsService`; `defaultHeaders` rejects secret header names at validation time.
- **AST-Level Security & Query/Mutation Separation (`graphql`)**: Every GraphQL document is parsed with `graphql`'s `parse()` before saving or execution:
  - Enforces a single named operation (or explicit `operationName`) and rejects `subscription` documents.
  - For `kind = 'query'` (or whenever `source.allowWrites === false`), requires `operation === 'query'`, rejecting `mutation` AST nodes with HTTP `422` (`GRAPHQL_OPERATION_NOT_PERMITTED`).
  - Enforces AST complexity guardrails: max selection depth (`<= 8`), max field aliases (`<= 20`), max fragment spreads (`<= 15`), and cycle-free fragment resolution — preventing GraphQL alias/depth amplification against upstream APIs.
  - All dynamic values pass strictly via GraphQL `variables` validated by `ajv` against `inputSchemaJson` (never string-interpolated into the GraphQL query text).
- **Schema Introspection**: Executes a bounded standard `__schema` introspection query (`timeoutMs: 10_000`, `maxBytes: 2 MiB`) extracting `queryType` / `mutationType` root fields, argument types, and object fields into `schema_snapshot_json`. For production GraphQL endpoints with introspection disabled, `/introspect` accepts an uploaded introspection JSON or SDL document fallback.

#### 5. Remote MCP Connector (`McpConnector`)
- **Transport & SSRF Safety**: Uses `@modelcontextprotocol/sdk` `Client` with `StreamableHTTPClientTransport` (preferred) or legacy `SSEClientTransport` (`@modelcontextprotocol/sdk/client/{streamableHttp,sse}.js`), injecting our SSRF-hardened DNS-pinned `safeOutboundRequest` as the transport's `fetch` function and decrypted auth headers via `requestInit` (`eventSourceInit` for SSE). **`StdioClientTransport` is strictly forbidden** for tenant-configured data sources to eliminate arbitrary local command execution (RCE).
- **Capability Introspection**: Calls `client.listTools()`, `client.listResources()`, and `client.listResourceTemplates()` (under `10s` timeout and `2 MiB` cap), caching tool names, descriptions, JSON `inputSchema`, `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`), and resource URIs into `schema_snapshot_json`. Untrusted tool descriptions are treated strictly as display/prompt data (delimited and truncated `<= 500` chars per tool).
- **Conservative Read/Write Classification**:
  - `kind = 'query'` may ONLY invoke MCP `resources/read` OR MCP tools explicitly annotated with `annotations.readOnlyHint === true`. Per the MCP specification, an omitted `readOnlyHint` defaults to `false` (mutating) and MUST be rejected for `kind = 'query'` (`422 WRITE_NOT_PERMITTED`).
  - `kind = 'action'` on an `allowWrites = true` MCP source invokes `client.callTool({ name, arguments })` with `ajv`-validated inputs, requires confirmation, and treats omitted `destructiveHint` conservatively as `isDestructive = true`.
- **Lifecycle**: Ephemeral/short-lived client sessions closed deterministically in `finally` (`await client.close()`), bounded by `timeoutMs` and response byte caps (`<= 2 MiB`).

#### 6. Open Mercato Domain Command Connector (`OmCommandConnector`)
- **Code-declared safe-command allowlist**: References ONLY a `commandId` registered in Open Mercato's canonical code-declared safe-command registry (`@open-mercato/shared/modules/workflows/safe-commands.ts` — where owning modules explicitly declare immutable `commandId`, mandatory `requiredFeatures`, and `risk` tier — plus tenant enablement policy). Arbitrary `commandRegistry` IDs are NEVER selectable by builders, and raw SQL/ORM writes to OM tables are forbidden.
- **Authorization & Execution**: Because `CommandBus.execute()` does not enforce HTTP route-level `requireFeatures`, `OmCommandConnector` MUST enforce wildcard-aware `hasAllFeatures(callerFeatures, [...safeCmd.requiredFeatures, ...operation.requiredFeatures])` (in addition to `data_sources.actions.execute` and `operation.allowedRoleIds`) before transforming validated catalog inputs into the command's Zod input and invoking `commandBus.execute(commandId, { input, ctx })` with the caller's exact `auth`, `tenantId`, `organizationScope`, `runAs` (preserving `onBehalfOfUserId` for AI runs), and `auditCorrelation: { dataOperationId, dataOperationSlug, executionId }`.
- **Undo & audit**: Returns `logEntryId` and `undoToken` (if `handler.isUndoable`) and persists `actionLogId` on `DataOperationExecution`.

#### 7. AI-Assisted Query Writer & Guided Setup (Existing Open Mercato AI Assistant)
So business analysts, ops leads, and support engineers can connect external systems and build typed queries/actions without mastering SQL, REST, GraphQL, MCP, or JSON Schema syntax, `data_sources` integrates directly with Open Mercato's existing AI Assistant framework:
- **Embedded `<AiChat>` (`@open-mercato/ui/ai`)**: Mounted inside a collapsible side panel (or docked via `useAiDock()` + `useAiChatSessions()`) in both the **Data Source Setup drawer** and the **Query & Action Playground**, gated by `useAiAssistantAvailable()` and `ai_assistant.view` (hiding cleanly when AI Assistant is unconfigured).
- **Dedicated Agent (`packages/core/src/modules/data_sources/ai-agents.ts`)**: Exports `defineAiAgent({ id: 'data_sources.query_assistant', readOnly: false, mutationPolicy: 'confirm-required', allowedTools: [...] })` with `resolvePageContext`:
  - Passing `pageContext={{ entityType: 'data_sources.source', recordId: sourceId }}` or `pageContext={{ entityType: 'data_sources.operation', recordId: operationId }}` hydrates ACL-verified (`rbacService.loadAcl`) source metadata + a bounded summary of `schema_snapshot_json` (top tables/columns, OpenAPI paths, GraphQL root fields, or MCP tools/resources) directly into the agent prompt.
  - Because `AiAgentPageContextInput` does not forward arbitrary unsaved browser editor drafts today, editor quick-actions (e.g., *"Fix this error"*, *"Add a status filter"*, *"Explain this query"*) send the current unsaved draft / last preview error cleanly in the user turn, while read tools (`data_sources.get_schema_snapshot`, `data_sources.preview_draft_query`) let the agent look up specific tables/types and self-verify read queries before proposing them.
- **One-Click Apply Cards via Custom `uiParts`**:
  - `data_sources.propose_operation_draft` (`isMutation: false`, `mcp: { expose: false }`) enqueues `{ componentId: 'data_sources:operation-draft-card', payload: { kind, targetType, dialect, definition, inputSchema, outputSchema, sampleInputs, previewSummary, warnings } }`.
  - `data_sources.propose_source_config` (`isMutation: false`, `mcp: { expose: false }`) enqueues `{ componentId: 'data_sources:source-config-draft-card', payload: { name, slug, connectorType, configJson, authType, nextSteps } }`.
  - Client registers both cards inside a scoped `createAiUiPartRegistry({ seedLiveApprovalCards: true })` (preserving all 4 frozen `prepareMutation` cards + citations!) wrapped in `DataSourcesEditorAiContext` so clicking **Apply to Editor**, **Run Preview**, or **Apply to Setup Form** updates React form state directly without remounting chat cards.
- **Strict Secret & Mutation Guardrails**:
  - The setup assistant **NEVER** asks for, accepts, or transmits passwords, API keys, Bearer tokens, or connection strings with embedded credentials. It pre-fills only non-secret fields and highlights the masked OM credentials fields for direct user entry into `integrationCredentialsService`.
  - Saving or updating a catalog operation directly from chat (`data_sources.save_operation`, `isMutation: true`, with `loadBeforeRecord`) is automatically intercepted by `prepareMutation()`, rendering the frozen `mutation-preview-card` with field diffs and requiring explicit user confirmation.

#### 8. Exposing Catalog Operations via Open Mercato's Own MCP Server
In addition to internal AI agents, the static catalog tools in `packages/core/src/modules/data_sources/ai-tools.ts` expose tenant-published operations (where `mcpEnabled === true`) through Open Mercato's existing MCP server (`packages/ai-assistant/src/modules/ai_assistant/lib/mcp-exposure.ts`):
- `data_sources.list_operations` (`isMutation: false`, `mcp: { expose: true }`) — lists caller-authorized operations where `mcpEnabled` (on `channel === 'mcp'`) or `aiEnabled` (on `channel === 'agent'`) is `true`.
- `data_sources.describe_operation` (`isMutation: false`, `mcp: { expose: true }`) — returns full `inputSchemaJson`, `outputSchemaJson`, kind, and confirmation/destructive metadata for one operation slug.
- `data_sources.run_query` (`isMutation: false`, `mcp: { expose: true }`) — executes read-only queries (`{ readOnlyHint: true }`) under caller RBAC.
- `data_sources.run_action` (`isMutation: true`, `isDestructive: (input) => ...`, `mcp: { expose: true, approvalMode: 'queue' }`) — under `OM_MCP_MUTATION_MODE=approval`, automatically queues an `AiPendingAction` via `resolveMutationGate()` and returns `{ status: 'pending_approval', pendingActionId, approvalPath }` so external MCP clients cannot mutate ERP or OM data without human sign-off.
- Internal UI authoring tools (`propose_operation_draft`, `propose_source_config`, `get_schema_snapshot`, `preview_draft_query`, `save_operation`) set `mcp: { expose: false }` so they are never exposed on the external MCP surface.

### Cross-Module Coupling Matrix

| Peer Module | Sanctioned Mechanism | Glue Owner | Behavior When Peer Is Absent |
|---|---|---|---|
| `integrations` | Hard `requires: ['integrations']` + Awilix DI (`integrationCredentialsService`, `integrationLogService`) + `integration.ts` registry | `data_sources` | Required peer; module refuses boot cleanly if missing. |
| `audit_logs` | `CommandBus` automatic `ActionLog` + soft FK UUID `actionLogId` | `data_sources` | `CommandBus` still executes; `actionLogId` stays `null`. |
| `dashboards` | Auto-discovered `widgets/dashboard/saved-query/widget.ts` | `data_sources` | Dashboard widget simply isn't loaded; core module works normally. |
| `customers` / `sales` / other detail hosts | UMES `widgets/injection-table.ts` wildcard entries (`detail:*:tabs`, `detail:*:sidebar`, `detail:*:header-actions`, `detail:*:status-badges`) targeting dot-normalized `detail:<module>.<entity>:*` spots; suppresses mounting empty wrappers when zero authorized bindings exist | `data_sources` | Injection spots don't render if host module is disabled; zero errors. |
| `workflows` | DI `workflowFunction:data_sources.*` + `registerWorkflowFunctions` + OpenAPI `CALL_API` + soft-optional `registerActivityType('RUN_CATALOG_OPERATION')` via `tryResolve` / runtime binding seam; resolves principal via `workflows` definition-grant / `userId` + `rbacService` (fail-closed) | `data_sources` | `try/catch` around optional registration; core module works normally. |
| `ai_assistant` | Auto-discovered `ai-tools.ts` (4 catalog tools exposed to AI agents & OM MCP server + internal UI drafting tools with `mcp: { expose: false }`) + `ai-agents.ts` (`data_sources.query_assistant`) + `<AiChat>` gated by `useAiAssistantAvailable()` | `data_sources` | AI Query Writer panel hides cleanly and tools remain unused when `ai_assistant` is disabled; zero runtime errors. |
| `cache` | DI `container.resolve('cache')` with tenant/org-scoped tags | `data_sources` | Falls back to uncached direct execution if cache service is unavailable. |
| `events` | `createModuleEvents` (`data_sources/events.ts`) | `data_sources` | Standard platform event bus; subscribers are decoupled. |

## 📝 Data Model

All entities live in `packages/core/src/modules/data_sources/data/entities.ts`, use UUID primary keys, `snake_case` table/column names, mandatory `tenant_id` and `organization_id` scoping, and `updated_at` for optimistic locking (default ON). Cross-module references (`action_log_id`, `allowed_role_ids_json`, `credential_ref`) store opaque IDs/UUIDs only — zero cross-module ORM relations or foreign keys.

### Entities

1. **`ExternalDataSource` (`external_data_sources`)**
   - `id` (UUID PK), `tenant_id` (UUID, not null), `organization_id` (UUID, not null)
   - `slug` (varchar 100, unique per `(tenant_id, organization_id)` where `deleted_at IS NULL`)
   - `name` (varchar 200), `description` (text, nullable)
   - `connector_type` (varchar 32: `'postgres' | 'rest_openapi' | 'graphql' | 'mcp'`)
   - `config_json` (jsonb — non-secret config only: for `postgres`: `{ host, port, database, sslMode, allowedSchemas, defaultTimeoutMs }`; for `rest_openapi`: `{ baseUrl, authType, openApiSpecUrl?, defaultHeaders?, apiKeyHeaderName?, apiKeyQueryName? }`; for `graphql`: `{ endpointUrl, authType, introspectionEnabled, defaultHeaders?, maxDepth?, maxAliases? }`; for `mcp`: `{ endpointUrl, transport: 'streamable_http' | 'sse', authType, defaultHeaders?, allowedToolNames? }`)
   - `credential_ref` (varchar 128 — immutable `'data_source:' + id`, pointing to `integrations:integration_credentials.integration_id`)
   - `allow_writes` (boolean, default `false`)
   - `status` (varchar 24: `'active' | 'disabled' | 'error'`, default `'active'`)
   - `last_health_status` (varchar 24, nullable: `'healthy' | 'degraded' | 'unhealthy'`)
   - `last_health_checked_at` (timestamptz, nullable), `last_health_latency_ms` (int, nullable)
   - `schema_snapshot_json` (jsonb, nullable — bounded `<= 2 MiB` introspected tables/columns or OpenAPI operations), `schema_introspected_at` (timestamptz, nullable)
   - `is_active` (boolean, default `true`), `created_at`, `updated_at`, `deleted_at`
   - **Indexes**: unique partial `(tenant_id, organization_id, slug) WHERE deleted_at IS NULL`; `(tenant_id, organization_id, connector_type, status)`.

2. **`DataOperation` (`data_operations`)**
   - `id` (UUID PK), `tenant_id` (UUID), `organization_id` (UUID)
   - `slug` (varchar 120, unique per `(tenant_id, organization_id)` where `deleted_at IS NULL`)
   - `name` (varchar 200), `description` (text, nullable), `category` (varchar 64, nullable)
   - `kind` (varchar 16: `'query' | 'action'`)
   - `target_type` (varchar 24: `'external_source' | 'om_command'`)
   - `data_source_id` (UUID, nullable, intra-module FK → `external_data_sources.id`, `ON DELETE RESTRICT`)
   - `command_id` (varchar 160, nullable — required when `target_type = 'om_command'`)
   - `status` (varchar 24: `'draft' | 'published' | 'archived'`, default `'draft'`)
   - `current_version` (int, default `1`), `published_version` (int, nullable)
   - `draft_definition_json` (jsonb — working definition edited in Playground: SQL text + parameter list, OR REST method/path/query/headers/bodyTemplate/responsePath, OR GraphQL `document` + `operationName` + `variablesMapping` + `responsePath`, OR MCP `{ targetKind: 'tool' | 'resource', toolName?, resourceUriTemplate?, argumentMappings }`, OR OM command param mapping)
   - `input_schema_json` (jsonb — JSON Schema Draft-2020-12 object for parameters)
   - `output_schema_json` (jsonb, nullable — JSON Schema for result shape / UI columns)
   - `execution_config_json` (jsonb — `{ timeoutMs, maxRows, maxBytes, cacheTtlSeconds, requiresConfirmation, isDestructive, confirmationMessage? }`)
   - `required_features_json` (jsonb — `string[]` immutable ACL feature IDs, default `[]`)
   - `allowed_role_ids_json` (jsonb — `string[]` immutable `auth:role` UUIDs, default `[]`, empty = any user with base ACL + `requiredFeatures`)
   - `ai_enabled` (boolean, default `false`), `mcp_enabled` (boolean, default `false`), `workflow_enabled` (boolean, default `true`), `ui_enabled` (boolean, default `true`)
   - `is_active` (boolean, default `true`), `created_by_user_id` (UUID, nullable), `created_at`, `updated_at`, `deleted_at`
   - **Indexes**: unique partial `(tenant_id, organization_id, slug) WHERE deleted_at IS NULL`; `(tenant_id, organization_id, kind, status)`; `(tenant_id, organization_id, data_source_id)`.

3. **`DataOperationVersion` (`data_operation_versions`)**
   - `id` (UUID PK), `tenant_id` (UUID), `organization_id` (UUID)
   - `operation_id` (UUID, intra-module FK → `data_operations.id`, `ON DELETE CASCADE`)
   - `version_number` (int)
   - `definition_json` (jsonb — immutable snapshot at publish time)
   - `input_schema_json` (jsonb), `output_schema_json` (jsonb, nullable), `execution_config_json` (jsonb)
   - `change_summary` (varchar 500, nullable), `created_by_user_id` (UUID, nullable), `created_at`
   - **Indexes**: unique `(operation_id, version_number)`; `(tenant_id, organization_id, operation_id, version_number DESC)`.

4. **`DataOperationBinding` (`data_operation_bindings`)**
   - `id` (UUID PK), `tenant_id` (UUID), `organization_id` (UUID)
   - `operation_id` (UUID, intra-module FK → `data_operations.id`, `ON DELETE CASCADE`)
   - `surface_type` (varchar 32: `'dashboard_widget' | 'detail_tab' | 'detail_sidebar' | 'detail_header_action' | 'detail_status_badge'`)
   - `target_entity_id` (varchar 160, nullable — e.g. `'customers.company'`, dot-normalized)
   - `spot_id` (varchar 180, nullable — e.g. `'detail:customers.company:tabs'`, dot-normalized matching `extension-points.ts`)
   - `label` (varchar 160)
   - `display_config_json` (jsonb — `{ visualization: 'table' | 'kpi' | 'kv' | 'action_button' | 'badge', paramMappings: Record<string, string>, columns?: Array<{ key, label, format? }>, refreshSeconds?: number, variant?: string }`)
   - `sort_order` (int, default `0`), `is_active` (boolean, default `true`), `created_at`, `updated_at`, `deleted_at`
   - **Indexes**: `(tenant_id, organization_id, spot_id, is_active, sort_order) WHERE deleted_at IS NULL`; `(tenant_id, organization_id, operation_id)`.

5. **`DataOperationExecution` (`data_operation_executions`)**
   - `id` (UUID PK), `tenant_id` (UUID), `organization_id` (UUID)
   - `operation_id` (UUID, nullable — null only for unsaved Playground previews), `operation_slug` (varchar 120, nullable), `operation_version` (int, nullable)
   - `data_source_id` (UUID, nullable)
   - `kind` (varchar 16: `'query' | 'action'`)
   - `consumer_channel` (varchar 24: `'playground' | 'ui_screen' | 'workflow' | 'ai_agent' | 'mcp' | 'api'`)
   - `actor_user_id` (UUID, nullable), `on_behalf_of_user_id` (UUID, nullable)
   - `status` (varchar 24: `'success' | 'error' | 'timeout' | 'denied' | 'cancelled'`)
   - `input_summary_json` (jsonb, nullable — redacted/truncated `<= 8 KiB`; secret keys scrubbed)
   - `row_count` (int, nullable), `response_bytes` (int, nullable), `duration_ms` (int)
   - `error_code` (varchar 64, nullable), `error_message` (text, nullable — sanitized, never raw stack/secrets)
   - `action_log_id` (UUID, nullable — soft reference to `audit_logs:action_logs.id`)
   - `correlation_id` (varchar 128, nullable)
   - `started_at` (timestamptz), `finished_at` (timestamptz)
   - **Indexes**: `(tenant_id, organization_id, started_at DESC, id DESC)` (keyset pagination); `(tenant_id, organization_id, operation_id, started_at DESC, id DESC)`; `(started_at)` (for retention pruning worker).

### Data Model Graph

```mermaid
flowchart LR
    classDef newEntity fill:#2f6feb,color:#fff,stroke:#1b4fb0
    classDef existingEntity fill:#e5e7eb,color:#111,stroke:#9ca3af

    entity_1["ExternalDataSource (external_data_sources)"]:::newEntity
    entity_2["DataOperation (data_operations)"]:::newEntity
    entity_3["DataOperationVersion (data_operation_versions)"]:::newEntity
    entity_4["DataOperationBinding (data_operation_bindings)"]:::newEntity
    entity_5["DataOperationExecution (data_operation_executions)"]:::newEntity

    entity_6["IntegrationCredentials (integration_credentials)"]:::existingEntity
    entity_7["IntegrationLog (integration_logs)"]:::existingEntity
    entity_8["ActionLog (action_logs)"]:::existingEntity
    entity_9["Role (roles)"]:::existingEntity

    entity_1 -->|"1-1 via credential_ref"| entity_6
    entity_1 -->|"1-n audit logs"| entity_7
    entity_1 -->|"1-n (data_source_id)"| entity_2
    entity_2 -->|"1-n (operation_id)"| entity_3
    entity_2 -->|"1-n (operation_id)"| entity_4
    entity_2 -->|"1-n (operation_id)"| entity_5
    entity_2 -.->|"n-n soft UUIDs (allowed_role_ids_json)"| entity_9
    entity_5 -.->|"n-1 soft UUID (action_log_id)"| entity_8
```

### Sensitive Data & Encryption

- **Source credentials**: Stored strictly via `integrationCredentialsService.save('data_source:' + source.id, credentials, scope)` (which enforces KMS DEK double-layer encryption, `pg_advisory_xact_lock`, fail-closed `CredentialsEncryptionUnavailableError` 503 when KMS is down, and `MaskedSecretDestinationChangedError` 422 on host/URL changes). No credential values ever touch `external_data_sources.config_json` or `data_operation_executions`.
- **Module encryption map (`packages/core/src/modules/data_sources/encryption.ts`)**: Declares `defaultEncryptionMaps: ModuleEncryptionMap[]` encrypting `data_sources:data_operation_execution` fields `input_summary_json` and `error_message` (which may contain customer emails, order numbers, or PII passed as query parameters), and all reads use `findWithDecryption` / `findOneWithDecryption` (5-arg signature with explicit tenant/org scope).
- **Redaction before persistence**: Any input parameter marked `writeOnly: true` or `x-sensitive: true` in `inputSchemaJson`, or matching `/password|secret|token|key|authorization/i`, is replaced with `"[REDACTED]"` before writing `input_summary_json`. Telemetry error reporting (`reportError`) NEVER includes `input_summary_json` or query row payloads.

### Caching, Scale & Retention

- **Read-query caching**: Optional per-operation `executionConfigJson.cacheTtlSeconds` (`0` = disabled by default, max `3600`). Uses DI `container.resolve('cache')` with deterministic SHA-256 key over `(tenantId, organizationId, operationId, publishedVersion, canonicalJson(validatedInputs))` and tags `['tenant:' + tenantId, 'org:' + organizationId, 'data_sources:op:' + operationId, 'data_sources:source:' + dataSourceId]`.
- **Cache invalidation**: Updating/publishing/rolling back/deleting an operation invalidates `data_sources:op:<operationId>`; updating/disabling/deleting a source or rotating its credentials invalidates `data_sources:source:<sourceId>`; executing an `action` on the same `dataSourceId` optionally invalidates `data_sources:source:<sourceId>` (configurable `invalidateSourceCache: boolean`, default `true` for actions).
- **Pagination & retention**: Execution history uses keyset cursor pagination (`(started_at, id)`, `pageSize <= 100`, default `25`). A scheduled queue worker (`data-sources-execution-pruner`, daily via `setup.ts`) prunes `data_operation_executions` older than `OM_DATA_SOURCES_EXECUTION_RETENTION_DAYS` (default `90`).

## 📝 API Contracts

All API routes live under `packages/core/src/modules/data_sources/api/`, export per-method `metadata` (`requireAuth`, `requireFeatures`), define Zod schemas in `data/validators.ts` + `openApi` route docs, and scope every query by `(tenantId, organizationId)`.

### ACL Features (`acl.ts`)

| Feature ID | Purpose |
|---|---|
| `data_sources.view` | List external data sources and inspect cached schemas |
| `data_sources.manage` | Create, edit, test, introspect, disable, and delete data sources |
| `data_sources.credentials.manage` | View masked credentials and save/rotate data source secrets |
| `data_sources.queries.view` | Browse saved queries and actions in the catalog |
| `data_sources.queries.manage` | Author, preview, publish, roll back, and bind read queries |
| `data_sources.queries.execute` | Execute published read queries (subject to per-operation ACL/roleIds) |
| `data_sources.actions.manage` | Author, publish, roll back, and configure mutating actions |
| `data_sources.actions.execute` | Execute published business actions (subject to per-operation ACL/roleIds) |
| `data_sources.executions.view` | View execution history and audit details |

### CRUD Routes (`makeCrudRoute`)

- `GET/POST/PUT/DELETE /api/data_sources/sources` (`entityId: 'data_sources:external_data_source'`, `data_sources.view` / `data_sources.manage`) — optimistic locking enabled (`updatedAt`). Never returns credentials; `PUT` rejects `host`/`port`/`baseUrl`/`sslMode` changes while stored credentials exist (`422 MASKED_SECRET_DESTINATION_CHANGED`) unless erased or atomically rotated with `data_sources.credentials.manage`.
- `GET/POST/PUT/DELETE /api/data_sources/operations` (`entityId: 'data_sources:data_operation'`, `data_sources.queries.view` / `data_sources.queries.manage`) — optimistic locking enabled (`updatedAt`). Command/mutation guard enforces `data_sources.actions.manage` whenever **either** the persisted row's `kind === 'action'` OR the incoming `kind === 'action'` (preventing a `queries.manage`-only user from deleting an action or flipping a query into an action).
- `GET/POST/PUT/DELETE /api/data_sources/bindings` (`entityId: 'data_sources:data_operation_binding'`, `data_sources.queries.view` / `data_sources.queries.manage`) — optimistic locking enabled (`updatedAt`).

### Operational & Execution Routes

All custom write endpoints below run the mutation guard registry (`runMutationGuards` + `bridgeLegacyGuard` + `afterSuccessCallbacks`).

| Endpoint | Method | Auth / ACL | Request / Response Summary |
|---|---|---|---|
| `/api/data_sources/sources/[id]/credentials` | `GET`, `PUT` | `data_sources.credentials.manage` | Masked credentials read/write delegating to `integrationCredentialsService`; resolves masking schema explicitly from `source.connectorType` (`getIntegration('data_sources_' + connectorType)?.credentials`, fail-closed if missing), binds destination fields inside the credentials envelope, enforces `If-Unmodified-Since`, `MaskedSecretDestinationChangedError` (422), KMS fail-closed (503). |
| `/api/data_sources/sources/[id]/test` | `POST` | `data_sources.manage` | `{}` → `{ ok, status: 'healthy'|'unhealthy', latencyMs, errorCode?, message? }`. Updates `lastHealth*` on source. |
| `/api/data_sources/sources/[id]/introspect` | `POST` | `data_sources.manage` | `{ openApiDocument?: object, graphqlIntrospectionJson?: object, graphqlSdl?: string }` (optional inline upload fallbacks for REST/GraphQL; triggers `information_schema` for Postgres, `__schema` for GraphQL, `tools/list` + `resources/list` for remote MCP) → `{ introspectedAt, summary: { tables?, operations?, graphqlFields?, mcpTools?, mcpResources? }, truncated: boolean }`. |
| `/api/data_sources/sources/[id]/schema` | `GET` | `data_sources.view` | Returns cached `schemaSnapshotJson` + `schemaIntrospectedAt`. |
| `/api/data_sources/operations/preview` | `POST` | `data_sources.queries.manage` (or `actions.manage`) | `{ dataSourceId?, targetType, kind, definition, inputSchema, inputs }` → `{ rows?, data, columns?, rowCount, truncated, durationMs, schemaWarnings?, dryRunPlan? }`. Enforces read-only for `query`; `kind = 'action'` is **strictly `dryRun: true`** on `/preview` (returns compiled SQL/HTTP/command plan without executing live writes — live mutations require saving & publishing so every external write is tied to an immutable `DataOperationVersion`). |
| `/api/data_sources/operations/[id]/publish` | `POST` | `data_sources.queries.manage` / `actions.manage` | `{ changeSummary? }` + `If-Unmodified-Since` → `{ operationId, publishedVersion, versionId }`. Creates immutable `DataOperationVersion`. |
| `/api/data_sources/operations/[id]/rollback` | `POST` | `data_sources.queries.manage` / `actions.manage` | `{ targetVersion: number }` + `If-Unmodified-Since` → `{ operationId, publishedVersion, undoToken }`. |
| `/api/data_sources/operations/[id]/versions` | `GET` | `data_sources.queries.view` | Lists immutable versions for an operation (paginated, `pageSize <= 100`). |
| `/api/data_sources/operations/[id]/execute` | `POST` | `data_sources.queries.execute` (`query`) or `data_sources.actions.execute` (`action`) + per-op `requiredFeatures` & `allowedRoleIds` | `{ inputs: Record<string, unknown>, confirmed?: boolean, channel?: 'ui_screen'|'api', idempotencyKey?: string }` → `{ executionId, version, status: 'success', data, rows?, columns?, rowCount?, truncated?, durationMs, cached: boolean, actionLogId?, undoToken? }`. Returns `409` (`CONFIRMATION_REQUIRED`) if `requiresConfirmation && !confirmed`, `422` on schema validation error, `403` on per-op ACL denial, `504` on timeout. |
| `/api/data_sources/executions` | `GET` | `data_sources.executions.view` | Keyset pagination (`cursor`, `limit <= 100`, filters: `operationId`, `dataSourceId`, `kind`, `status`, `channel`, `actorUserId`, `from`, `to`). |
| `/api/data_sources/bindings/resolve` | `GET` | `data_sources.queries.execute` OR `data_sources.actions.execute` (any-of gate; filtered per binding's operation `kind` + per-op ACL/roleIds) | `?spotId=...` or `?targetEntityId=...` → returns only active bindings for that surface whose underlying published operation the caller is authorized to execute (action-only users see bound action buttons without needing `queries.execute`). |

### Commands & Undo Contract

Every state mutation executes through a registered singular-named command (`packages/core/src/modules/data_sources/commands/*.ts`):

- `data_sources.source.create` / `.update` / `.delete` — undoable (soft-delete marks `deleted_at` + disables connector access while retaining encrypted credentials so undo restores a working source; explicit credential revoke or hard purge calls standalone `eraseIntegrationCredentials(em, credentialRef, scope)` and is marked non-reversible in log metadata).
- `data_sources.operation.create` / `.update` / `.delete` — undoable (restores prior `draftDefinitionJson` / schemas / permissions / soft-delete state).
- `data_sources.operation.publish` / `.rollback` — undoable (restores previous `publishedVersion` pointer; immutable `DataOperationVersion` rows remain append-only for audit).
- `data_sources.binding.create` / `.update` / `.delete` — undoable.
- `data_sources.action.execute` — wraps external and OM-native action runs in a single auditable `ActionLog` entry (`replayable: false` for external side effects; for `om_command` actions, delegates directly to `commandBus.execute(commandId, ...)` so native `undoToken` works out of the box).

### Events (`events.ts`)

Declared via `createModuleEvents({ moduleId: 'data_sources', events } as const)`:
- `data_sources.source.created`, `data_sources.source.updated`, `data_sources.source.deleted`, `data_sources.source.health_changed`
- `data_sources.operation.published`, `data_sources.operation.rolled_back`
- `data_sources.operation.executed` (`excludeFromTriggers: true` for read queries to avoid feedback loops; payload excludes raw row data and secrets)
- `data_sources.action.executed` (triggerable by workflows/notifications; carries `operationId`, `operationSlug`, `executionId`, `status`, `actorUserId`, `durationMs`, no secrets)

## 📝 UI/UX

All backend screens use Open Mercato's Design System primitives (`Page`, `DataTable`, `CrudForm`, `StatusBadge`, `Alert`, `FormField`, `SectionHeader`, `CollapsibleSection`, `LoadingMessage`, `Spinner`, `EmptyState`, `useConfirmDialog`, `flash`), semantic tokens only (no hardcoded Tailwind color shades, no arbitrary font sizes, no middots `·`), `lucide-react` icons (`size-4` / `size-5`), `apiCall` / `useGuardedMutation` (never raw `fetch`), `useT()` / `resolveTranslations()` for all strings, `Cmd/Ctrl+Enter` submit + `Escape` cancel on dialogs, and `aria-label` on every icon-only button.

### Illustrative Proposal Mockups

Static HTML proposals live under `.ai/specs/assets/external-data-sources-query-action-catalog/` (pending review — not yet an accepted `Prototype:`):

1. **External Data Sources & Schema Explorer** — [`mockup-01-data-sources-list.png`](assets/external-data-sources-query-action-catalog/mockup-01-data-sources-list.png) ([HTML](assets/external-data-sources-query-action-catalog/mockup-01-data-sources-list.html)): `/backend/data-sources` showing configured **PostgreSQL**, **REST/OpenAPI**, **GraphQL**, and **Remote MCP** sources with health `StatusBadge`s, read-only/write-enabled indicators, test/introspect actions, an expandable live Schema/Tool Explorer, and a **Guided Setup with AI** button.
2. **Query & Action Playground** — [`mockup-02-query-action-playground.png`](assets/external-data-sources-query-action-catalog/mockup-02-query-action-playground.png) ([HTML](assets/external-data-sources-query-action-catalog/mockup-02-query-action-playground.html)): `/backend/data-sources/operations/[id]` split-pane editor with SQL/REST/GraphQL/MCP/OM-Command definition on the left, explicit Input/Output JSON Schema & test parameter inputs on the right, live preview result table (`3 rows — 42 ms — Read-Only Tx`), consumer toggles (Screen / Workflow / AI Agent / OM MCP Server), RBAC role/feature selector, **Ask AI Query Writer** trigger, and `Publish v3` CTA.
3. **Catalog & Execution History** — [`mockup-03-catalog-and-executions.png`](assets/external-data-sources-query-action-catalog/mockup-03-catalog-and-executions.png) ([HTML](assets/external-data-sources-query-action-catalog/mockup-03-catalog-and-executions.html)): `/backend/data-sources/operations` & `/backend/data-sources/executions` showing the shared catalog of named queries and approved business actions (`Open Customer Orders`, `Shipment Status`, `Retry Order Export`, `Shopify Inventory (GraphQL)`, `Linear Issue Lookup (MCP)`) with version badges, consumer chips (including `OM MCP Server`), and immutable execution history table (`actor`, `channel`, `status`, `duration`, `rows`, `ActionLog` link).
4. **Live Embedded Screen & Guarded Business Action** — [`mockup-04-embedded-customer-screen.png`](assets/external-data-sources-query-action-catalog/mockup-04-embedded-customer-screen.png) ([HTML](assets/external-data-sources-query-action-catalog/mockup-04-embedded-customer-screen.html)): Customer Company Detail (`/backend/customers/companies/[id]`) demonstrating an injected `ERP Orders (Live)` tab powered by `"open-customer-orders"` bound to `{{record.externalCode}}`, an inline `Retry Order Export` approved business action button with confirmation dialog, and a live ERP status badge in the header — all without importing ERP rows into OM tables.
5. **AI Query Writer & Guided Source Setup (GraphQL + MCP + SQL)** — [`mockup-05-ai-query-writer-and-mcp.png`](assets/external-data-sources-query-action-catalog/mockup-05-ai-query-writer-and-mcp.png) ([HTML](assets/external-data-sources-query-action-catalog/mockup-05-ai-query-writer-and-mcp.html)): Playground & Setup view with the embedded Open Mercato `<AiChat>` (`data_sources.query_assistant`) side drawer showing plain-language query generation over an introspected GraphQL / MCP / PostgreSQL schema, a live `data_sources:operation-draft-card` with one-click **Apply to Editor** & **Run Preview**, and a non-secret `data_sources:source-config-draft-card` guided setup flow showing how credentials stay strictly outside LLM chat.

### Frontend Architecture Contract

#### 1. Server/Client Boundary Map

| Route / Surface | Server Root | Client Islands | Data Owner | Notes |
|---|---|---|---|---|
| `/backend/data-sources` | `backend/data-sources/page.tsx` | `DataSourcesTableClient`, `SourceDrawerClient`, `SchemaExplorerClient`, `DataSourcesAiAssistantClient`, `SourceConfigDraftCard` | Server initial list + `/api/data_sources/sources` | No page-root `"use client"`; AI drawer lazy-loaded only when opened & `useAiAssistantAvailable()` is true |
| `/backend/data-sources/operations` | `backend/data-sources/operations/page.tsx` | `OperationsCatalogTableClient` | Server initial list + `/api/data_sources/operations` | Uses standard `<DataTable>` |
| `/backend/data-sources/operations/[id]` | `backend/data-sources/operations/[id]/page.tsx` | `OperationPlaygroundClient`, `SchemaEditorPanelClient`, `ExecutionPreviewClient`, `DataSourcesAiAssistantClient`, `OperationDraftCard` | Server loads operation + versions; client runs preview/publish via `apiCall` | Split into `< 300 LOC` leaf islands; `<AiChat>` lazy-loaded on toggle |
| `/backend/data-sources/executions` | `backend/data-sources/executions/page.tsx` | `ExecutionsHistoryTableClient`, `ExecutionDetailDrawerClient` | Keyset-paginated `/api/data_sources/executions` | No page-root `"use client"` |
| Dashboard Widget | `widgets/dashboard/saved-query/widget.ts` | `SavedQueryWidgetClient` | `/api/data_sources/operations/[id]/execute` | Lazy-loaded per dashboard instance |
| Detail Page Injection | `widgets/injection/record-operations/widget.ts` | `RecordOperationsPanelClient`, `RecordActionButtonClient` | `/api/data_sources/bindings/resolve` + `/execute` | Rendered only when active bindings exist for spot |

#### 2. `"use client"` Ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `DataSourcesTableClient.tsx` | Interactive `DataTable` filters, row actions, `useConfirmDialog`, drawer state | `backend/data-sources/page.tsx` | None (uses `@open-mercato/ui`) | AbortController on test/introspect calls | Server-only table cannot run inline health tests/confirmations |
| `SourceDrawerClient.tsx` | Slide-over source create/edit `CrudForm` + masked credentials tab with `useGuardedMutation` | `DataSourcesTableClient.tsx` | None | Reset form state & abort in-flight save on close | Dedicated route reload loses table filter context |
| `SchemaExplorerClient.tsx` | Collapsible tree state, search filter, click-to-insert field/endpoint | `SourceDrawerClient.tsx`, `OperationPlaygroundClient.tsx` | None | Pure React state, no timers | Static list unusable for 100+ tables/endpoints |
| `OperationsCatalogTableClient.tsx` | Tabbed Queries/Actions `DataTable`, filter chips, quick-run dialog trigger | `backend/data-sources/operations/page.tsx` | None | Standard `DataTable` lifecycle | Server-only table cannot switch tabs or open quick-run dialogs |
| `OperationPlaygroundClient.tsx` | Stateful SQL/REST/Command form, keyboard `Cmd/Ctrl+Enter` preview shortcut, optimistic-lock `useGuardedMutation` | `backend/data-sources/operations/[id]/page.tsx` | None in MVP (plain monospace `<textarea>` with line numbers — no Monaco/CodeMirror) | Abort in-flight preview on unmount/re-run | Monaco/CodeMirror rejected to keep bundle & RAM budgets near zero |
| `SchemaEditorPanelClient.tsx` | Dynamic parameter row builder + JSON Schema preview toggle | `OperationPlaygroundClient.tsx` | None | Pure controlled form state | Raw JSON textarea alone causes frequent syntax errors |
| `ExecutionPreviewClient.tsx` | Result table / JSON tab switch, truncation banner, copy button | `OperationPlaygroundClient.tsx` | None | Truncate client DOM render at 200 visible rows + pagination | Rendering 2,000 raw rows in DOM risks jank |
| `ExecutionsHistoryTableClient.tsx` | Keyset pagination, filter bar, slide-over detail drawer | `backend/data-sources/executions/page.tsx` | None | Standard `DataTable` lifecycle | Offset pagination fails at scale |
| `ExecutionDetailDrawerClient.tsx` | Slide-over drawer inspecting decrypted/redacted inputs, error summary, and `ActionLog` link | `ExecutionsHistoryTableClient.tsx` | None | Abort detail fetch on drawer close | Inline table expansion crowds narrow columns |
| `SavedQueryWidgetClient.tsx` | Dashboard widget settings form + `refreshToken` effect + live view | `widgets/dashboard/saved-query/widget.ts` | None (reuses existing `@open-mercato/ui` KPI/table primitives) | Abort fetch on unmount/refreshToken change | Static SSR cannot respect live dashboard refresh |
| `RecordOperationsPanelClient.tsx` | UMES `InjectionSpot` client widget resolving record bindings + empty-wrapper suppression when zero bindings match | `widgets/injection/record-operations/widget.ts` | None | Memoized binding key on `(spotId, resourceId)` | Hard-coding widgets per module breaks decoupling |
| `RecordActionButtonClient.tsx` | UMES `detail:*:header-actions` guarded action button + `useConfirmDialog` + `useGuardedMutation` | `widgets/injection/record-operations/widget.ts` | None | Guard against double-click with pending lock | Raw inline form breaks confirmation & optimistic-lock conventions |
| `DataSourcesAiAssistantClient.tsx` | Collapsible/dockable `<AiChat>` host wired to `data_sources.query_assistant`, `useAiAssistantAvailable()`, `DataSourcesEditorAiContext`, and scoped `createAiUiPartRegistry({ seedLiveApprovalCards: true })` | `DataSourcesTableClient.tsx`, `OperationPlaygroundClient.tsx` | Lazy-loaded (`React.lazy` / dynamic import) `@open-mercato/ui/ai` only when drawer opens | Stable `conversationId` per draft session; hides cleanly when AI unavailable | Building a custom LLM chat UI would duplicate `ai-assistant` auth, streaming, and `prepareMutation` |
| `OperationDraftCard.tsx` | Renders `data_sources:operation-draft-card` `uiPart` with syntax preview, JSON Schema summary, and one-click Apply-to-Editor / Run-Preview buttons reading `DataSourcesEditorAiContext` | `DataSourcesAiAssistantClient.tsx` | None | Pure display + context callback; falls back to Copy/Open when docked outside editor | Raw markdown code blocks force non-technical users to copy-paste SQL/GraphQL/JSON Schema manually |
| `SourceConfigDraftCard.tsx` | Renders `data_sources:source-config-draft-card` `uiPart` pre-filling non-secret source config fields in `SourceDrawerClient` while directing secrets to the masked credentials form | `DataSourcesAiAssistantClient.tsx` | None | Never displays or accepts secret fields | Letting AI call credential-save endpoints would leak secrets through LLM prompts and `AiPendingAction` |

#### 3. Client Blob Guardrail & Budgets

| Budget | Default Target | Spec Value |
|---|---|---|
| Generated backend page-root `"use client"` | 0 new unallowlisted | 0 (all `page.tsx` files are Server Components) |
| Touched client page/root files over 300 LOC | 0 unless justified | 0 (Playground split into 3 focused islands `< 280 LOC` each) |
| Heavy browser libraries at page/provider root | 0 | 0 (no Monaco/CodeMirror/GraphQL IDE in MVP; monospace `<textarea>` + structured builder) |
| Per-route hydration smoke test | Required for each changed interactive route | Required for all 4 `/backend/data-sources*` routes + embedded Customer detail tab |
| Performance evidence | Static check + runtime/build signal | `yarn check:client-boundaries` + `yarn build:app` route bundle check |

#### 4. Provider / Bootstrap Scope

| Provider / Bootstrap | Global? | Scope | Why | Exit criteria to narrow |
|---|---|---|---|---|
| None | No | Route-scoped only | All data sources UI state lives inside route islands or UMES spots; zero global React providers added | N/A |

#### 5. Test & Evidence Plan

- Playwright hydration smoke + interactive tests (`.ai/qa/AGENTS.md` self-contained API fixtures + teardown):
  1. Source create → test → introspect → masked credential edit + destination-change 422 rejection.
  2. Playground preview → save → publish v1 → execute → rollback.
  3. Execution history keyset pagination + `403` denied audit row.
  4. Customer Company detail page injected tab rendering live query + guarded action confirmation modal.
- Static verification: `yarn check:client-boundaries`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn typecheck`, `yarn test`, `yarn build:app`.

## 📝 Edge Cases & Failure Scenarios

| Scenario | System Behavior | User-Visible Feedback |
|---|---|---|
| External PostgreSQL or REST API hangs / times out | Connector aborts via `statement_timeout` + `AbortSignal` at `timeoutMs` (default 10s, max 30s); logs `status = 'timeout'` | HTTP `504` (`EXECUTION_TIMEOUT`); Playground / widget shows `<Alert status="warning" style="light">` with elapsed time and Retry button |
| Query returns > `maxRows` (default 500) or > `maxBytes` (2 MiB) | SQL wraps with `LIMIT (maxRows + 1)` and HTTP streams with hard byte cap; truncates cleanly without OOM | Response carries `truncated: true`; UI displays an info banner ("Showing first 500 rows — add a filter or increase limit") |
| KMS unavailable or DEK unreadable when testing/running a source | `integrationCredentialsService` fails closed (`CredentialsEncryptionUnavailableError`) | HTTP `503` (`CREDENTIALS_ENCRYPTION_UNAVAILABLE`) or `409` (`CREDENTIALS_UNDECRYPTABLE`); UI prompts admin to check KMS / re-enter credentials |
| DNS rebinding attack (hostname initially resolves public, then swaps to `169.254.169.254`) | `assertSafeTcpHost` / `safeOutboundRequest` pins the validated IP on socket connect and re-validates every redirect hop | Blocked with `422` (`DATA_SOURCE_HOST_BLOCKED`); logged with `status = 'error'` |
| External REST API returns 302 redirect to another domain | Manual redirect handler re-vets target URL against SSRF and strips `Authorization`/`Cookie`/API-key headers on cross-origin hops | Either follows safely without leaking secrets or returns `422` if target is blocked |
| Concurrent edits to a Data Source or Operation | Optimistic locking (`If-Unmodified-Since` / `updatedAt`) rejects stale writes | HTTP `409`; UI invokes `surfaceRecordConflict(err, t)` offering reload without silent overwrite |
| Deleting a Data Source still referenced by Operations | Intra-module FK `ON DELETE RESTRICT` + command pre-check | HTTP `409` (`DATA_SOURCE_IN_USE`) listing count of dependent operations; requires archiving/repointing them first |
| Referenced OM record field for a screen binding is missing/null (e.g. `externalCode` empty) | Binding resolver skips execution before calling `/execute` | Widget shows neutral `<EmptyState>` explaining which record field is required to query the external source |
| AI agent attempts a mutating catalog action while tenant AI policy is `read-only` | `checkAgentPolicy()` strips `data_sources.run_action` before tool exposure | Agent sees only `list_operations` and `run_query`; cannot propose mutations |
| Underlying external DB schema changes (column renamed/dropped) after operation published | Execution returns sanitized SQL/HTTP/GraphQL/MCP error (`EXTERNAL_QUERY_FAILED`); output schema mismatch emits `schemaWarnings` | Widget renders `<ErrorMessage>` without crashing host page; execution log records failure for builder debugging |
| GraphQL endpoint disables `__schema` introspection in production | `/introspect` detects introspection-disabled error and prompts for optional JSON introspection or SDL upload | `<Alert status="info" style="light">` with upload fallback; Playground remains usable manually or with uploaded schema |
| Remote MCP tool omits `annotations.readOnlyHint` | Connector classifies tool conservatively as mutating (`action`-only) and blocks binding it as `kind = 'query'` | HTTP `422` (`WRITE_NOT_PERMITTED`) in Playground; schema explorer labels tool `Mutating (unannotated)` |
| User pastes a password or API token into the AI Query Writer / Setup chat | Agent system prompt refuses handling secrets; `propose_source_config` Zod schema rejects credential keys (`password`, `token`, `apiKey`, `secret`) | Assistant reminds user to enter secrets directly in the masked OM credentials form |

## 📝 Risks & Impact Review

| Risk | Severity | Affected Area | Mitigation | Residual Risk |
|---|---|---|---|---|
| **SSRF / Internal Network Pivoting** via tenant-supplied Postgres host or REST URL | Critical | Network / Multi-tenant isolation | Fail-closed private IP/hostname/IPv6 blocking in shared `url-safety.ts` + DNS-pinned sockets + manual redirect re-vetting with cross-origin auth-header stripping + env-only `OM_DATA_SOURCES_ALLOW_PRIVATE_HOSTS` allowlist + `MaskedSecretDestinationChangedError`. | Operator misconfiguration of overly broad CIDR in `OM_DATA_SOURCES_ALLOW_PRIVATE_HOSTS` (documented operational warning). |
| **SQL Injection or Unauthorized External Writes** via parameterized queries | Critical | External ERP databases | Strict lexical placeholder-to-`$1..$N` compilation (zero string interpolation), single-statement check, `SET TRANSACTION READ ONLY` + `allowWrites: false` default, separate `action` kind + ACL + confirmation gate. | Read-only SQL can still run expensive analytical queries; mitigated by `statement_timeout`, `LIMIT` cap, and `max: 3` per-source pool cap (recommend read-replica DB credentials in UI helper text). |
| **Credential Leakage** in logs, execution history, AI chat, or telemetry | High | Security / Compliance | Secrets stored only in `integrationCredentialsService` (KMS fail-closed); masked on GET; `writeOnly` / secret-key scrubbing before `DataOperationExecution` persistence; `encryption.ts` encrypts `input_summary_json` & `error_message`; telemetry strips payloads. | Builder accidentally returning a secret column in a `SELECT *` query (mitigated by schema column picker & output schema projection). |
| **Privilege Escalation** via Workflows or AI Agents executing actions | High | RBAC / Audit | `DataOperationExecutor` always evaluates caller's `userFeatures` + `requiredFeatures` + `allowedRoleIds`; AI `run_action` is gated by `prepareMutation()`; OM-native actions execute under caller's `CommandRuntimeContext` + `onBehalfOfUserId`. | Over-broad `allowedRoleIds` configured by tenant admin (visible in Catalog UI & audited in `ActionLog`). |
| **External Latency / Pool Exhaustion** degrading OM request threads | Medium | Availability / Performance | Strict `max: 3` connections per source, global LRU pool cap (50), `10s` default timeout, optional DI cache TTL for hot screen widgets, streaming byte cap (`2 MiB`), client AbortController on navigation. | Burst traffic across many uncached dashboard widgets (mitigated by per-tenant rate limit + optional cache TTL). |
| **GraphQL Depth / Alias Amplification & Unauthorized Mutations** | High | External GraphQL APIs | `graphql` AST parsing enforces single operation, rejects `mutation`/`subscription` on read queries, enforces depth `<= 8`, aliases `<= 20`, fragment spreads `<= 15`, and strict `variables` binding. | Upstream GraphQL resolvers with high per-field cost (mitigated by `timeoutMs` and `2 MiB` byte cap). |
| **Remote MCP RCE (`stdio`) / Untrusted Tool Prompt Injection / Mislabelled Writes** | Critical | Platform host & external MCP servers | `StdioClientTransport` strictly banned; Streamable HTTP/SSE routed through DNS-pinned `safeOutboundRequest`; omitted `readOnlyHint` conservatively treated as mutating + `destructive: true`; tool descriptions truncated (`<= 500` chars) and delimited as untrusted data when hydrated into `data_sources.query_assistant`. | Malicious upstream MCP server falsely annotating a mutating tool as `readOnlyHint: true` (mitigated by tenant admin allowlisting `allowedToolNames` and `allowWrites: false` default). |
| **Secret Exposure via AI Query Writer / Guided Setup** | High | LLM providers & `AiPendingAction` logs | `propose_source_config` rejects secret keys via Zod; credentials never enter LLM tool args, `fieldDiff`, or chat history; user enters secrets exclusively in the masked OM credentials form (`integrationCredentialsService`). | User manually pasting secrets into free-text chat (mitigated by client warning hint + PII/secret input reminder). |
| **Package Boundary & Connector Dependencies (`pg`, `@modelcontextprotocol/sdk`, `graphql`)** (`packages/core` vs `packages/data-sources`) | Medium | Monorepo architecture | Connector interface (`DataSourceConnector`) isolates `pg`, `graphql`, and `@modelcontextprotocol/sdk` behind dedicated adapter files (`connectors/{postgres,graphql,mcp}.ts`), making extraction to `packages/data-sources/` straightforward; flagged as Q2 `⚠ NEEDS HUMAN CONFIRMATION` before Phase 1 code begins. | Small refactor if moved after Phase 1 starts. |

### Migration & Backward Compatibility (`BACKWARD_COMPATIBILITY.md`)

- **Auto-discovery files (§1)**: Zero changes to existing conventions; `data_sources` uses standard `acl.ts`, `di.ts`, `events.ts`, `encryption.ts`, `integration.ts`, `setup.ts`, `ai-tools.ts`, `widgets/dashboard/`, `widgets/injection-table.ts`.
- **Types & Interfaces (§2)**: Strictly additive — adds `'data_source'` to `IntegrationCategory`, `'external_data_sources'` to `IntegrationHubId`, and additive helpers (`assertSafeTcpHost`, `safeOutboundRequest`) to `@open-mercato/shared/lib/url-safety.ts`. Existing `safeOutboundFetch`, `IntegrationDefinition`, and `AiToolDefinition` contracts remain unchanged.
- **Events (§5), Widget Spots (§6), API Routes (§7), DI Keys (§9), ACLs (§10)**: 100% additive under the new `data_sources` namespace; no existing routes, spots, keys, or ACL IDs modified or removed.
- **DB Schema (§8)**: 100% additive — 5 new tables (`external_data_sources`, `data_operations`, `data_operation_versions`, `data_operation_bindings`, `data_operation_executions`) with standard migrations + snapshot. Rollback is a clean table drop (no existing tables altered).

## 📋 Phasing

- **Phase 1 — External Data Sources (PostgreSQL, REST/OpenAPI, GraphQL, Remote MCP), Introspection, Read Query Playground & AI Query Writer (MVP)**: Tenant-scoped PostgreSQL, REST/OpenAPI, GraphQL, and remote MCP connections on top of `integrationCredentialsService`, shared SSRF hardening, schema/OpenAPI/GraphQL/MCP introspection, parameterized read-only `query` authoring/preview/publish/execute, `/backend/data-sources` + Playground UI, and embedded Open Mercato `<AiChat>` (`data_sources.query_assistant`) for plain-language query drafting and guided non-secret source setup. *Independently shippable value: non-experts can connect an ERP DB, REST, GraphQL, or MCP service and build/run validated, RBAC-gated queries with AI assistance.*
- **Phase 2 — Approved Business Actions, Versioning & Execution History**: External write actions (`allowWrites` opt-in across PostgreSQL, REST, GraphQL mutations, and MCP mutating tools), OM-native `CommandBus` actions (code-declared safe commands preserving orders/payments/inventory rules & undo), immutable version history + rollback, per-operation `requiredFeatures`/`allowedRoleIds` gating, and keyset-paginated `DataOperationExecution` audit log + retention pruner. *Independently shippable value: support runs governed actions like "Retry Order Export" with full auditability.*
- **Phase 3 — OM Screen Embedding (Dashboards & Record Detail Injection)**: Reusable Dashboard Widget (`data_sources.saved_query_widget`), `DataOperationBinding` CRUD, and UMES `InjectionSpot` widgets for dot-normalized record detail tabs, sidebars, status badges, and guarded header action buttons with `{{record.*}}` context mapping. *Independently shippable value: live external ERP/GraphQL/MCP data and actions right inside Customer/Order screens without importing data.*
- **Phase 4 — Workflows, AI Agent & Open Mercato MCP Server Consumers + Delta Archive**: Workflow `EXECUTE_FUNCTION` DI handlers + optional `RUN_CATALOG_OPERATION` activity type with typed `outputContract`, AI Assistant + Open Mercato MCP Server 4-tool pack (`list_operations`, `describe_operation`, `run_query`, `run_action` with `prepareMutation` & `mcp: { expose: true, approvalMode: 'queue' }`), end-to-end integration tests, and archiving the Delta into `.ai/specs/capabilities/`.

## 📋 Implementation Plan

### Phase 1: External Data Sources, Introspection, Read Query Playground & AI Query Writer

1. **Shared SSRF & hardened outbound network helpers** — Add `assertSafeTcpHost` (DNS-pinned private IP check + `OM_DATA_SOURCES_ALLOW_PRIVATE_HOSTS` allowlist) and `safeOutboundRequest` (manual redirects with cross-origin auth-header stripping, streaming byte cap, total timeout) to `packages/shared/src/lib/url-safety.ts`; add `'data_source'` / `'external_data_sources'` to `packages/shared/src/modules/integrations/types.ts`. Verify with unit tests covering IPv4/IPv6/CIDR allowlist, DNS rebinding, redirect header stripping, and byte cap.
2. **Module scaffold, entities, encryption map & migrations** — Scaffold `packages/core/src/modules/data_sources/` (`index.ts`, `acl.ts`, `setup.ts`, `events.ts`, `encryption.ts`, `integration.ts`, `di.ts`), create `ExternalDataSource`, `DataOperation`, `DataOperationVersion`, and `DataOperationExecution` entities, run `yarn generate` and `yarn db:generate`, verify only intended migration + snapshot changes.
3. **Connectors & Introspectors (PostgreSQL, REST/OpenAPI JSON, GraphQL, Remote MCP)** — Implement `PostgresConnector` (lexical `:param`/`{{param}}` → `$1..$N` compiler ignoring `::`/`:=`, single-statement read guard, `SET TRANSACTION READ ONLY`, `set_config('statement_timeout', $1, true)`, cursor-based row cap, bounded LRU pool with graceful `pool.end()`, `information_schema` introspector), `RestOpenApiConnector` (auth schemes via `integrationCredentialsService`, safe path/query/header/JSON binding, secret-header blocklist, local `$ref` OpenAPI 3.0/3.1 JSON parser), `GraphqlConnector` (`graphql` AST parser enforcing `operation === 'query'` for read queries, depth/alias/fragment caps, strict `variables` binding, `__schema` introspection + SDL/JSON upload fallback), and `McpConnector` (`StreamableHTTPClientTransport` + legacy `SSEClientTransport` wrapped in `safeOutboundRequest`, `stdio` forbidden, `tools/list` + `resources/list` introspection, conservative `readOnlyHint` enforcement). Verify with unit tests for all 4 connectors (SQLi, `::` casts, path traversal, GraphQL mutation/depth rejection, MCP unannotated-tool read rejection, SSRF).
4. **Source & Read-Query API routes + commands** — Implement CRUD routes (`makeCrudRoute` with optimistic locking and destination-change enforcement across `config_json` + credential envelope) and operational routes (`/sources/[id]/{credentials,test,introspect,schema}`, `/operations/{preview,[id]/publish,[id]/execute}`) with `runMutationGuards`, `ajv` validation, DI cache support, and execution logging. Verify with API integration tests (self-contained fixtures + teardown).
5. **Backend UI: Data Sources list, Schema Explorer & Query Playground** — Build Server Component roots + `< 300 LOC` client islands (`DataSourcesTableClient`, `SourceDrawerClient`, `SchemaExplorerClient`, `OperationPlaygroundClient`, `SchemaEditorPanelClient`, `ExecutionPreviewClient`) supporting all 4 connector types with full i18n keys (`en`, `pl`, `de`, `es`), DS compliance, and Playwright E2E test covering create → test → introspect → preview → publish → execute.
6. **AI Query Writer & Guided Source Setup (`data_sources.query_assistant`)** — Add `ai-agents.ts` (`defineAiAgent` with ACL-scoped `resolvePageContext` schema hydration), internal drafting tools (`get_schema_snapshot`, `preview_draft_query`, `propose_operation_draft`, `propose_source_config` with `mcp: { expose: false }`, plus `save_operation` with `isMutation: true` + `loadBeforeRecord`), and lazy-loaded `<AiChat>` side panel (`DataSourcesAiAssistantClient`, `OperationDraftCard`, `SourceConfigDraftCard` using `createAiUiPartRegistry({ seedLiveApprovalCards: true })` and `useAiAssistantAvailable()`). Verify with unit + Playwright tests covering one-click Apply-to-Editor, secret-key rejection in `propose_source_config`, and graceful hiding when AI Assistant is disabled.

### Phase 2: Approved Business Actions, Versioning & Execution History

7. **OM-Native Command Connector & External Action Execution** — Implement `OmCommandConnector` gated by `@open-mercato/shared/modules/workflows/safe-commands.ts` + wildcard-aware `hasAllFeatures` and delegating to `commandBus.execute()` with caller `CommandRuntimeContext`, `onBehalfOfUserId`, and `auditCorrelation`; enable external write execution (`allowWrites: true`) across PostgreSQL writes, REST mutating methods, GraphQL `mutation` ASTs, and MCP `tools/call`; add `data_sources.action.execute` command; enforce `requiresConfirmation` (`409 CONFIRMATION_REQUIRED`) and two-layer authorization (`acl.ts` + `requiredFeatures` + immutable `allowedRoleIds`). Verify with unit + integration tests (including `403` denied audit rows and OM command `undoToken` round-trip).
8. **Version History, Rollback & Execution Audit Log** — Implement `/operations/[id]/versions`, `/operations/[id]/rollback` (undoable command with `If-Unmodified-Since`), keyset-paginated `GET /api/data_sources/executions` (via `findWithDecryption`), and `data-sources-execution-pruner` scheduled worker. Verify with unit + API integration tests.
9. **Backend UI: Catalog & Execution History views** — Build `/backend/data-sources/operations` (Catalog with Query/Action tabs, consumer chips including `OM MCP Server`, permission badges) and `/backend/data-sources/executions` (keyset-paginated `DataTable` + `ExecutionDetailDrawerClient`), plus action confirmation dialog in Playground. Verify with Playwright E2E tests and `yarn check:client-boundaries`.

### Phase 3: OM Screen Embedding (Dashboards & Record Detail Injection)

10. **Operation Bindings entity, API & resolver** — Add `DataOperationBinding` migration + CRUD route (optimistic locking) + `GET /api/data_sources/bindings/resolve` (any-of `queries.execute`/`actions.execute` gate, filtered per binding's operation `kind` + per-op authorization) + safe `{{record.*}}` context parameter mapper. Verify with unit + API integration tests.
11. **Dashboard Widget & UMES Detail Page Injection** — Implement `widgets/dashboard/saved-query/widget.ts` + `SavedQueryWidgetClient.tsx` and `widgets/injection/record-operations/widget.ts` + `widgets/injection-table.ts` registering wildcard entries (`detail:*:tabs`, `detail:*:sidebar`, `detail:*:header-actions`, `detail:*:status-badges`) for dot-normalized `detail:<module>.<entity>:*` hosts, suppressing empty wrappers when zero authorized bindings exist, and using `useGuardedMutation` + `useConfirmDialog` for actions. Verify with Playwright E2E test embedding a live query tab and guarded action button on a Customer Company detail page (self-contained fixture + teardown) + empty-wrapper check + `module-decoupling.test.ts` pass.

### Phase 4: Workflows, AI Agent & Open Mercato MCP Server Consumers + Delta Archive

12. **Workflows integration (decoupled)** — Register `workflowFunction:data_sources.run_query` and `workflowFunction:data_sources.run_action` in `di.ts` + `registerWorkflowFunctions` (principal resolution via `workflows` definition-grant/`userId` + `rbacService`, dry-run refusal), verify `CALL_API` OpenAPI discovery, and add soft-optional `RUN_CATALOG_OPERATION` activity type registration via runtime binding seam with dynamic `outputContract` and dry-run `mock`. Verify with unit + workflow execution integration test (and verify graceful degradation when `workflows` is disabled).
13. **AI Assistant & Open Mercato MCP Server 4-tool pack** — Extend `packages/core/src/modules/data_sources/ai-tools.ts` with `data_sources.list_operations`, `data_sources.describe_operation`, `data_sources.run_query` (`isMutation: false`, `mcp: { expose: true }`), and `data_sources.run_action` (`isMutation: true`, `isDestructive` predicate from operation metadata, `loadBeforeRecord` summary for `mutation-preview-card`, `mcp: { expose: true, approvalMode: 'queue' }`), plus optional `defineAiAgentExtension`. Verify with unit + integration tests confirming `prepareMutation()` intercepts `run_action` in chat, `resolveMutationGate()` queues `AiPendingAction` over MCP in `approval` mode, internal drafting tools remain hidden from MCP (`expose: false`), and per-op ACLs are enforced.
14. **Archive the Delta** — After implementation merges, archive the `## 📝 Delta` capability specs into `.ai/specs/capabilities/external-data-sources.md`, `.ai/specs/capabilities/data-operation-catalog.md`, and `.ai/specs/capabilities/data-operation-consumers.md` per `references/delta-format.md`, and run the full validation gate (`yarn build:packages`, `yarn generate`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn typecheck`, `yarn test`, `yarn build:app`).

## 📋 Final Compliance Report

| Area | Status | Notes |
|---|---|---|
| Scope cohesion & phasing | Gated on Q1 & Q2 (`⚠ NEEDS HUMAN CONFIRMATION`) | Adversarial review flagged `SPLIT` (Phases 3–4 independently deployable over `/execute` seam) and Q2 (`packages/core` + `pg` vs `packages/data-sources`); both surfaced as explicit draft PR merge gates |
| Architecture & module isolation | Compliant | Intra-module FKs only; dot-normalized `detail:<module>.<entity>:*` UMES spots with empty-wrapper suppression; soft-optional coupling to `workflows`, `ai_assistant`, `dashboards`, detail hosts; `requires: ['integrations']` |
| Data integrity & security | Compliant | Credentials via `integrationCredentialsService` with explicit `connectorType` schema resolution + destination binding across `config_json` & envelope; `encryption.ts` for execution logs; DNS-pinned SSRF guard; parameterized `$1..$N` SQL (ignoring `::`/`:=`) + cursor-capped `READ ONLY` tx; code-declared safe-command allowlist + `hasAllFeatures` for `OmCommandConnector` |
| Commands, events & naming | Compliant | Plural module `data_sources`; singular entity/command/event names; undoable mutations (soft-delete retains credentials until explicit revoke/hard purge); OM-native actions via `CommandBus` |
| Canonical UI & DS compliance | Compliant | `makeCrudRoute`, `CrudForm`, `DataTable`, `apiCall`, `useGuardedMutation`, `<Alert status="warning" style="light">`, no middots, semantic tokens, `lucide-react`, complete 15-file Frontend Architecture Contract (lazy-loaded `<AiChat>` with `seedLiveApprovalCards: true`) |
| Backward compatibility | Compliant | 100% additive across all 13 `BACKWARD_COMPATIBILITY.md` surfaces |

## 📝 Changelog

### 2026-12-07 — Revision 2: GraphQL, MCP (External Client & OM Server), and AI Query Writer / Guided Setup
- Added `graphql` (`GraphqlConnector` with `graphql` AST query/mutation separation, depth/alias/fragment limits, `__schema` introspection + SDL/JSON upload fallback) and `mcp` (`McpConnector` over `StreamableHTTPClientTransport`/legacy `SSEClientTransport` wrapped in `safeOutboundRequest`, `stdio` forbidden, conservative `readOnlyHint`/`destructiveHint` classification) as first-class external data source connectors.
- Added two-way MCP support exposing tenant-published catalog operations (`mcpEnabled: true`) on Open Mercato's existing MCP server (`mcp: { expose: true, approvalMode: 'queue' }` for `run_action`; `expose: false` for internal authoring tools).
- Added AI-Assisted Query Writer & Guided Connection Setup via existing Open Mercato `<AiChat>` + `defineAiAgent('data_sources.query_assistant')` with ACL-scoped `resolvePageContext` schema hydration, custom `uiParts` (`data_sources:operation-draft-card`, `data_sources:source-config-draft-card`), `prepareMutation` save gating, and strict zero-secret-in-chat hygiene.
- Extended Q2 (`⚠ NEEDS HUMAN CONFIRMATION`) to cover `graphql` (net-new production dep) and `@modelcontextprotocol/sdk` alongside `pg`, added Q8, and added Mockup #5 plus updated Mockups #1–#3.

### 2026-12-07 — Initial Specification & Adversarial Review Fixes
- Authored full autonomous specification for External Data Sources (PostgreSQL + REST/OpenAPI) & Query/Action Catalog with schema introspection, parameterized Playground, versioning, RBAC, execution history, OM screen embedding, Workflows, and AI Agent reuse.
- Addressed all 13 findings from the adversarial staff-engineer review (split-storage destination-change bypass, `OmCommandConnector` safe-command allowlist + ACL check, `connectorType` credential schema resolution, Postgres `::`/`:=` + cursor row cap + `set_config`, dot-normalized UMES spot IDs + empty-wrapper suppression, Workflows principal/dry-run contract, DS `<Alert status>` + middot cleanup, 4 missing `"use client"` ledger rows, CRUD/preview/optimistic-lock/secret-header hardening, soft-delete credential retention, missing Delta scenarios, `pg.Pool` graceful `pool.end()`), and escalated Q1 alongside Q2 to `⚠ NEEDS HUMAN CONFIRMATION`.

### Review — 2026-12-07
- **Reviewer**: Agent (fresh-context adversarial subagent)
- **Security**: Passed after revision (fixed split-storage credential exfiltration, `OmCommandConnector` ACL allowlist, `getSchema` connector-type lookup, `defaultHeaders` secret blocklist, preview dry-run-only for actions)
- **Performance**: Passed after revision (added `pg.Pool` LRU `pool.end()` lifecycle, server-side cursor row cap, keyset pagination)
- **Cache**: Passed (DI cache with tenant/org/op/source tags and write invalidation)
- **Commands**: Passed after revision (aligned soft-delete undo with credential retention; `If-Unmodified-Since` on bindings & rollback)
- **Risks**: Passed (explicit mitigations & residual risks documented)
- **Verdict**: Approved (draft PR gated on human confirmation of Q1 scope split and Q2 package placement)
