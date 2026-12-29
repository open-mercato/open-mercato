# Customers Module — Agent Guidelines

**This is the reference CRUD module.** When building new modules, copy patterns from here first.

## Always

1. **MUST use this module as the template** for new CRUD modules — copy file structure and patterns
2. **MUST include all standard module files** — use the list below as a checklist
3. **MUST use `makeCrudRoute` with `indexer: { entityType }`** for query index coverage
4. **MUST wire custom field helpers** for create/update/response normalization
5. **MUST capture custom field snapshots** in command `before`/`after` payloads for undo support
6. **MUST use `useGuardedMutation` for non-`CrudForm` backend writes** (`POST`/`PUT`/`PATCH`/`DELETE`) and pass `retryLastMutation` in injection context

## Ask First

- Ask before changing this module's reference patterns, standard module-file checklist, or AI mutation policies.
- Ask before changing customer data model relationships that downstream modules may copy.

## Never

- Never bypass custom field normalization in CRUD create/update/read responses.
- Never omit undo snapshots for custom field mutations.
- Never write backend `POST`/`PUT`/`PATCH`/`DELETE` actions outside `CrudForm` without `useGuardedMutation`.

## Validation Commands

```bash
yarn db:generate
yarn generate
yarn workspace @open-mercato/core build
```

## Key Reference Files — Copy From Here

| When you need | Copy from |
|---------------|-----------|
| CRUD API route | `api/people/route.ts` |
| Undoable commands | `commands/people.ts` |
| Backend list page | `backend/customers/people/page.tsx` |
| Backend create page | `backend/customers/people/create/page.tsx` |
| Backend detail page | `backend/customers/people/[id]/page.tsx` |
| OpenAPI helper | `api/openapi.ts` |
| Custom field integration | `api/people/route.ts` (create/update flows) |
| Search config | `search.ts` |
| Events declaration | `events.ts` |
| Module setup | `setup.ts` |
| ACL features | `acl.ts` |
| Custom entities | `ce.ts` |
| DI registrar | `di.ts` |

## Data Model Constraints

- **People** — individual customers. MUST have name; email/phone optional but searchable
- **Companies** — business customers. MUST have name; tax ID optional
- **Deals** — sales opportunities. MUST link to a person or company
- **Activities** — native non-email interactions can be unlinked. Email MUST reference a person or company.
- **Todos** — action items. MUST have an assigned user
- **Comments** — notes on records. MUST reference the parent entity
- **Addresses** — multi-address support. MUST link to person or company via FK

## New Entity Checklist For Agents

When creating a new entity or CRUD slice, copy the customers module structure first, then align with `packages/core/AGENTS.md` and `packages/cli/AGENTS.md`.

1. Define MikroORM v7 entities in `data/entities.ts` with decorators imported from `@mikro-orm/decorators/legacy`.
2. Use UUID primary keys, snake_case table/column names, `organization_id`, `tenant_id`, and standard timestamp/soft-delete columns. For a **user-editable** entity, include `updated_at` (onCreate+onUpdate) so optimistic locking works, and return `updatedAt` from its CRUD list/detail responses.
3. Add validators, commands, CRUD route, backend pages, ACL, setup grants, events, search, and translations as applicable. Edit/delete UI: prefer `CrudForm` (auto-derives the optimistic-lock header from `initialValues.updatedAt`); for custom list-row/dialog mutations, wrap with `withScopedApiRequestHeaders(buildOptimisticLockHeader(record.updatedAt), …)` and `surfaceRecordConflict(err, t)`.
4. Generate or author the migration for only this entity change, then update the module's `migrations/.snapshot-open-mercato.json`.
5. Run `yarn db:generate` again as a no-op check; expected output for the touched module is `no changes`.

## CRUD API Pattern

The CRUD factory API route (`api/people/route.ts`) demonstrates:

1. Using `makeCrudRoute` with `indexer: { entityType }` for query index coverage
2. Wiring custom field helpers for create/update/response normalization
3. Query engine integration for filtering, pagination, sorting
4. Scoped payloads with `withScopedPayload`
5. OpenAPI export for API documentation

## Undoable Commands Pattern

Commands (`commands/people.ts`) demonstrate:

1. Create/update/delete with undo support
2. Custom field snapshot capture in `before`/`after` payloads (`snapshot.custom`)
3. Restore via `buildCustomFieldResetMap(before.custom, after.custom)` in undo
4. Side effects with `emitCrudSideEffects` and `emitCrudUndoSideEffects`
5. Include `indexer: { entityType, cacheAliases }` in both directions
6. **Prefer `runCrudCommandWrite` for new commands** that combine entity writes + custom fields + side effects in one logical step. Reference: the migrated `updateDealCommand.execute` in `commands/deals.ts`. See `packages/core/AGENTS.md` → Entity Update Safety for the contract and `packages/shared/AGENTS.md` → `commands/runCrudCommandWrite` for the import.

## Transaction Safety

- Multi-phase scalar + relation mutations (e.g. update commands that also sync tags) use `withAtomicFlush(em, phases, { transaction: true })` from `@open-mercato/shared/lib/commands/flush` — never interleave `em.find`/`em.findOne` between a scalar mutation and `em.flush()`.
- Side effects (`emitCrudSideEffects`) and cache invalidation fire **after** commit, outside the `withAtomicFlush` block. See `packages/core/AGENTS.md` → "Entity Update Safety — `withAtomicFlush`" and `.ai/specs/2026-06-05-cache-safety-always-consistent.md`.

## Custom Field Integration

Use `collectCustomFieldValues()` from `@open-mercato/ui/backend/utils/customFieldValues`:
- Pass `{ transform }` to normalize values (e.g., `normalizeCustomFieldSubmitValue`)
- Works for both `cf_` and `cf:` prefixed keys
- Pass `entityIds` to form helpers so correct custom-field sets are loaded
- If the module ships default custom fields, declare them in `ce.ts` via `entities[].fields` so `yarn mercato entities install` can repair existing tenants.

## Search Configuration

`search.ts` demonstrates all three search strategies:
- `fieldPolicy` for fulltext indexing
- `buildSource` for vector embeddings
- `formatResult` for human-friendly search result presentation

## Backend Page Structure

- **List page**: `DataTable` with filters, search, export, row actions
- **Create page**: `CrudForm` with fields, groups, custom fields
- **Detail page**: Tabbed layout with entity data, related entities, activities, timeline

## Component replacement handles

Target these sections from `widgets/components.ts`. The avatar props types are exported from `@open-mercato/core/modules/customers/components/detail/DetailHeaderAvatar`.

| Handle | Props |
| --- | --- |
| `section:customers.companies.detailHeader.avatar` | `CompanyDetailHeaderAvatarProps` with `data: CompanyOverview` and `displayName: string` |
| `section:customers.people.detailHeader.avatar` | `PersonDetailHeaderAvatarProps` with `data: PersonOverview` and `displayName: string` |
| `section:customers.companies.detailTabs` | `CompanyDetailTabsProps` |
| `section:customers.people.detailTabs` | `PersonDetailTabsProps` |
| `section:customers.deals.detailTabs` | `DealDetailTabsProps` |
| `section:customers.deals.pipelineCard` | `DealCardProps` |
| `section:customers.deals.viewTabs` | `ViewTabsRowProps` |
| `section:customers.calendar-event-editor.type-panel` | `CalendarEventTypePanelProps` |

Keep the avatar footprint at `xl` for companies and `lg` for people. When a wrapper fetches an image, cache the lookup by record ID and render `Original` with the received props while it loads.

## Module Files Checklist — All MUST Be Present

`acl.ts`, `ce.ts`, `di.ts`, `events.ts`, `index.ts`, `notifications.ts`, `search.ts`, `setup.ts`, `analytics.ts`, `vector.ts`

## CLI Commands

- `mercato customers seed-perf` generates deterministic CRM fixtures for dedicated test tenants using `@open-mercato/shared/lib/perfSeed` (`sha256` + `mulberry32` PRNG, shared CLI options/checkpoints/locks/fail-closed encryption) with Customers-specific custom-field definition loading (`loadScopedCustomFieldDefs`) and profile generation (`perf-v1`/`perf-v2`). Supply a tenant, an organization within it, and an owners file containing users from that tenant (`--owners-file` is required unless `--dry-run` is set). Use a distinct output directory per dataset and keep it for `--resume`. Reusing an output directory requires the same generation inputs. An existing, unrelated dataset requires explicit `--allow-non-empty`. After seeding, run both `mercato search reindex --tenant <id> --org <id> --force` and `mercato query_index reindex --tenant <id> --force` to populate search and query indexes.

## AI Agents in This Module

This module is the reference implementation for the AI framework. Copy `ai-agents.ts` + `ai-tools.ts` when adding AI agents to other modules. See `/framework/ai-assistant/agents` for the full guide.

| Agent ID | Mode | Policy | Purpose |
|----------|------|--------|---------|
| `customers.account_assistant` | chat | `confirm-required`; tenant overrides may restrict to `read-only`, never escalate | Explores people, companies, deals, activities, tasks, addresses, tags, and settings; whitelisted stage, comment, and activity writes require approval. See `ai-agents.ts`. |
| `customers.update_deal_stage` | tool (mutation) | Agent mutation policy applies through `prepareMutation` + the approval card | Moves deals between stages or open/won/lost statuses. Declared in `ai-tools/deals-pack.ts`; blocked when the agent is read-only. |
| `customers.deal_analyzer` | chat, `executionEngine: 'stream-text'` | `confirm-required` | Multi-step agentic demo that exercises loop primitives from PRs #1856..#1869. Calls `customers.analyze_deals`, ranks deals by health score and separates values by currency. Only an explicit operator request for a stage change leads to `customers.update_deal_stage`, after which `loop.stopWhen` ends the loop for human review. `loop.prepareStep` scopes the active tool set by step without overriding the model. It intentionally leaves `defaultProvider` and `defaultModel` unset so runtime resolution uses `OM_AI_PROVIDER` / `OM_AI_MODEL` or tenant/runtime overrides. |
| `customers.deal_analyzer_tool_loop` | chat, `executionEngine: 'tool-loop-agent'` | `confirm-required` | Sibling agent identical to `customers.deal_analyzer` but dispatched via `ToolLoopAgent`. Proves the mutation-approval gate holds for both execution engines (TC-AI-AGENT-LOOP-006). |
| `customers.email_thread_summarizer` | object, tool-less | `read-only` | Summarizes one CRM email thread and rates the counterparty sentiment for the timeline's Summarize toggle. The feature runs it only through `POST /api/customers/interactions/{id}/thread-summary` and the shared `aiAgentObjectRunner` port (`lib/emailThreadSummaryRunner.ts`). Like every object-mode agent it can also be run with caller-supplied text through `POST /api/ai_assistant/ai/run-object`, never through chat; requires `customers.email.summarize`. Email bodies are untrusted input: never give this agent tools. |

`<AiChat agent="customers.account_assistant" />` is injected in two places (both live in `widgets/injection/`):
- People list: `data-table:customers.people.list:search-trailing` via the `ai-assistant-trigger` widget.
- Deal detail: `detail:customers.deal:header` via the `ai-deal-detail-trigger` widget.

`<AiChat agent="customers.deal_analyzer" />` is injected on the Deals list page:
- Deals list: `data-table:customers.deals.list:search-trailing` via the `ai-deal-analyzer-trigger` widget. Selected deal IDs are passed as `pageContext.recordId` (comma-separated UUIDs) so the agent can scope its `customers.analyze_deals` call to the operator's current selection.
