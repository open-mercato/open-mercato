# AI Answer Sources from Record Reads

Extends: .ai/specs/2026-10-21-chat-run-tracing-and-citations.md
Supersedes: .ai/specs/2026-10-21-chat-run-tracing-and-citations.md — sections: 5. Citations (Emission, Rendering)

> **Status:** Draft · **Date:** 2026-12-03 · **Packages:** `@open-mercato/shared` (`lib/ai/citations.ts`, `lib/ai/tool-types.ts`), `@open-mercato/ai-assistant` (module `ai_assistant`), `@open-mercato/ui` (`src/ai`), `@open-mercato/core` (customers, catalog, warranty_claims, inbox_ops, staff, eudr) · **Brief:** product-owner brief "citations for record-reading AI tools" (2026-12-03), decisions quoted in [Decisions this spec implements](#-decisions-this-spec-implements).

## 📝 TLDR

Operators using the in-app AI chat should see, under each answer, the records that answer is actually about ("based on Jan Kowalski"), each linking to that record's backend page. Today only `search.*` and `attachments.get_document_sections` produce sources, and they list everything the tool returned (15 search hits → 15 sources). This spec proposes that read tools across modules register the records they return as **candidates** in a per-turn server-side ledger, the model declares which candidates it presented through a new `meta.cite_sources` tool, and the runtime appends one grounded citations part at the end of the turn: **Sources** (declared ∩ candidates, 5 shown then "Show more") and a collapsed **Records read (N)** list (every candidate; also the fallback when the model declares nothing).

## 📝 Problem Statement

1. **Domain reads never cite.** `customers.get_person`, `catalog.get_product`, `warranty_claims.get_claim` and ~25 other read tools call no citation helper (verified by inventory on `67e6432c32`). A typical CRM answer therefore shows no sources at all.
2. **Existing sources are "what was read", not "what is said".** `search-pack.ts:147-161` emits one citation per hit. An answer that discusses one deal out of 15 hits shows 15 numbered sources; the `[1]`, `[2]` the model writes cannot match them.
3. **Sources are delivered inside tool output.** `emitCitations` enqueues the part on the per-call `uiParts` buffer, which `mergeUiPartsIntoToolResult` (`agent-tools.ts:413`) folds into the tool result. The model re-reads the whole citation list as tool output (tokens it does not need), and the client and the persistence path (`chat/route.ts:283-309`) rebuild sources from tool outputs, so nothing on the server can decide "these are the answer's sources" after the model has answered.

## 📝 Prior spec drift

- `2026-10-21-chat-run-tracing-and-citations.md` §5 Emission says `emitCitations` enqueues `{ componentId, props: { citations, title } }`; the code enqueues `payload` (`packages/shared/src/lib/ai/citations.ts:89`). Immaterial — the client reads both.
- Same section: "OSS chat renders what tools emitted and does not verify it." This spec replaces that rule (Supersedes line above).
- Brief: "`attachments.read_attachment` (page: `/backend/storage/attachments/[id]`)". No such page exists — only `/backend/storage/attachments` and `/backend/storage/attachments/[id]/sections/[anchorKey]` (`packages/core/src/modules/attachments/backend/storage/attachments/`). See Resolved assumptions Q6.

## 📝 Decisions this spec implements

Made by the product owner on 2026-12-03, not reopened here:

| # | Decision | Where in this spec |
|---|---|---|
| D1 | Sources = what the answer presents. Tools register candidates (not displayed); the model states which it uses (e.g. `meta.cite_sources({ refs })`); the server shows only stated refs that are candidates from the same turn. Applies to existing `search.*` / `attachments.get_document_sections` too, and to derived/analysis tools. | §Architecture 1–3 |
| D2 | Two levels: "Sources" (declared+verified, shown) and collapsed "Records read (N)" (all candidates), which is also the fallback when nothing is declared. No model action is required for the fallback. | §UI/UX |
| D3 | Forcing the declaration only if cheap and non-disruptive; not required. | §Architecture 4 |
| D4 | Per-sentence citations out of scope; no parsing of model text. | Non-goals |
| D5 | Contract changes acceptable; persisted `ai_assistant:citations` parts, stored messages and run citations must still render. | §Migration |
| D6 | One record = one source: `kind: 'record'`, `ref: '<entityId>:<recordId>'` with search's entity ids. | §Architecture 5 |
| D7 | Links come from each module's existing search URL builders; a missing builder is added; no client-side kind→URL map. | §Architecture 6 |
| D8 | Sources list shows 5, then "Show more (N)". Server caps unchanged: 20 per call, 50 per run. | §UI/UX, §Caps |
| D9 | Agent prompts explain that sources appear automatically and suggest using [1], [2]. The re-review defers inline numbering until the declaration protocol can confirm the displayed positions. | §Architecture 4 |
| D10 | Labels match the search presenter title for the same record. | §Architecture 6 |
| D11 | Candidates: single-record reads, list/search reads, derived tools reading identifiable records with a backend page. Excluded: config/reference reads, pure aggregates, mutations, `meta.*`/plumbing, OpenCode/MCP search tools. | §Tool coverage |
| D12 | "Link to filtered list" sources deferred. | Non-goals |

## 📝 Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|---|---|---|---|
| Q1 | How do the two levels reach the client: a part per tool call (today), or one part the runtime appends at the end of the turn? | One part at turn end, injected by the runtime into the UI message stream from the ledger; tools no longer put citations in their output. | Grounding needs a point after the answer where the server holds both the candidates and the declaration; per-call parts cannot be filtered after the fact and cost model tokens. Reuses the existing stream wrapper (`injectTaskPlanIntoStream`). | reversible |
| Q2 | Person/company search records are keyed by the **profile** id (`customers:customer_person_profile:<profileId>`), but `list_people` / `list_companies` return only the customer id. Keep the search identity (D6)? | Keep it. `get_person`/`get_company` already return `profile.id`; the two list tools add one scoped batch lookup of profile ids for the returned page. Each candidate also carries the customer id as a match alias, so the model can declare the id it saw. | D6 is explicit and makes a search hit and a `get_person` read collapse into one source. The extra cost is one indexed query per list call. Reported in the PR as "more expensive than expected", not changed. | reversible |
| Q3 | Sub-records without their own backend page (activities, tasks, comments, addresses, tags, prices, product media, product tags, record attachments): cite them, cite their parent, or skip? | Skip in this spec. Their parent record becomes a source when the model read it through `get_*` / `list_*`. | D11 requires "a backend page"; these only exist as anchors on the parent page, and resolving the parent kind/label costs an extra lookup per row (`list_activities` returns no parent kind). Smallest scope; the parent-cite rule can follow. | reversible |
| Q4 | Candidate cap: D8 keeps 20 per call / 50 per run, but a `list_deals` page holds up to 100 rows and the model may present row 30. (Interpretation of D8, surfaced for the owner.) | The ledger (memory only, never persisted) keeps up to 100 candidates per call and 200 per turn so any row of a returned page can be declared and verified. What is displayed and persisted stays within D8: Sources ≤ 20 per turn (one `meta.cite_sources` call accepts ≤ 20 refs), Records read ≤ 20 per tool call and ≤ 50 per turn, run citations ≤ 50. | Keeps the display caps as decided while not making records beyond position 20 un-citable. | reversible |
| Q5 | Fallback presentation when nothing is declared: collapsed or expanded "Records read"? | Collapsed, same as always. The disclosure is visible under the answer with its count. | D2 says the list is "closed by default"; it is still source information. Switching the fallback to expanded is a one-line change. | reversible |
| Q6 | `attachments.read_attachment` / `list_record_attachments`: the brief names a page `/backend/storage/attachments/[id]` that does not exist. | Not candidates in this spec (no backend page). `attachments.get_document_sections` keeps citing sections (`kind: 'attachment'`). | Adding an attachment detail page is a UI feature, not a citation change. | reversible |
| Q7 | Prompt guidance: per-agent sentence (D9) or runtime-injected? | Runtime-injected section, appended to chat agents that can declare sources (same pattern as `TASK_PLAN_RUNTIME_PROMPT_SECTION`); the existing per-agent source sentences (customers `ai-agents.ts:163-164`, catalog `:187-188`) are removed. | One wording, cannot drift per module, and new citing tools get the guidance without editing agents. Only agents that can declare sources receive the guidance. | reversible |
| Q8 | Should the public helper keep the name `emitCitations`? | Yes. The same signature supports candidate registration for opted-in chat tools and existing UI part emission for other callers. | Opted-in tools adopt D1 while existing callers retain their emission behavior. Behaviour change documented in `UPGRADE_NOTES.md`. | reversible |
| Q9 | One spec or two (two-level mechanism vs. per-module tool coverage)? | One spec, two phases. Phase 1 (mechanism) ships alone and already fixes the search noise; Phase 2 (module coverage) depends on it. | Coverage without the mechanism would multiply the "everything read" noise D1 rejects, so Phase 2 cannot ship first. | reversible |

## 📝 Proposed Solution

```mermaid
flowchart LR
  subgraph Turn["one chat request (runAiAgentText)"]
    T1["read tool<br/>emitCitations(ctx, …)"] -->|register| L[("per-turn ledger<br/>(new, memory only)")]
    T2["search.hybrid_search<br/>(changed: registers)"] -->|register| L
    M["meta.cite_sources({ refs })<br/>(new)"] -->|declare| L
    L --> I["stream wrapper before 'finish'<br/>(new, next to task-plan injector)"]
  end
  I -->|"data-ai-citations chunk:<br/>{ citations: verified, read: candidates }"| C["useAiChat → CitationsPart<br/>(changed: two levels)"]
  I --> P["chat route persistence<br/>(changed: reads the chunk)"]
  L --> R["run capture → ai_agent_runs.citations<br/>(changed: cited flag)"]
```

Takeaway: candidates and the declaration meet in one server-side object per turn, so the only thing that reaches the operator is "declared ∩ returned", and the fallback needs no model action.

**Alternatives considered**

| Alternative | Why not |
|---|---|
| Keep per-call parts in tool output; `meta.cite_sources` emits a second part; client hides unreferenced read parts. | Grounding would run on the client from data the model also sees; the persisted transcript would still contain every read part as "sources" for old renderers; model tokens stay wasted. |
| Model writes a fenced `open-mercato:sources` block in its text; server parses it. | D4 / prior spec: no parsing of model text for citations. A fence leaks into copy/paste and shared transcripts. |
| Make `meta.cite_sources` mandatory via `toolChoice` in `prepareStep`. | Forces an extra model step on every turn that read records, including turns where the answer cites nothing; D3 allows it only if cheap. |
| Dedupe person sources by `href` instead of switching list tools to profile ids (Q2). | Identity by URL breaks when a page route changes and contradicts D6. |

**Non-goals:** per-sentence linking of `[n]` (D4); filtered-list sources (D12); citations on MCP, `/tools/execute`, object mode, or Agent Orchestrator runs (no chat surface; `ctx.citationCandidates` stays undefined there, exactly like `uiParts` today); an attachment detail page (Q6).

## 📝 Architecture

### 1. Candidate ledger (`@open-mercato/shared`, `@open-mercato/ai-assistant`)

- `McpToolContext` gains `citationCandidates?: AiCitationCandidateCollector` (`packages/shared/src/lib/ai/tool-types.ts`, additive, next to `uiParts`). Interface: `register(candidates: readonly AiCitationCandidate[]): void`. `AiCitationCandidate = AiCitation & { aliases?: string[] }` — `aliases` are extra ids the model may use to declare the record (Q2); they are matching hints, never displayed or persisted.
- `resolveAiAgentTools` (`lib/agent-tools.ts:493`) creates one `createCitationLedger()` per request beside `uiPartQueue` and returns it on `ResolvedAgentTools` as `citationLedger`. Each opted-in citing tool call's `freshContext` (`agent-tools.ts:401`) gets its own collector from `ledger.forCall()`: registrations are staged per call and committed to the turn ledger only when `executeTool` succeeds (dropped on failure). Parallel calls in one step each stage independently; commit order is completion order, which determines registration order and which candidates fit when the turn cap is reached. `defineApiBackedAiTool` spreads the context (`api-backed-tool.ts:58`), so `toOperation` / `mapResponse` see it without changes.
- Ledger (`ai_assistant/lib/citation-ledger.ts`, new): ordered map keyed by `kind+ref+locator` (the existing `citationKey`). A later registration of the same key fills missing `label`/`href` but never overwrites present ones (first tool wins). Bounded per Q4 (100 per call, 200 per turn; overflow logged once). Holds `declared: string[]` in declaration order.
- The ledger is created only by the chat path. MCP, `/tools/execute`, approval-gated mutation execution and object mode do not set `citationCandidates`.

### 2. `emitCitations` registers instead of rendering

`emitCitations(ctx, citations, { title? })` keeps its signature and return value (accepted, normalized list). New behaviour: normalize (validation, unsafe-href drop, dedupe — unchanged), then `ctx.citationCandidates?.register(accepted)`. When a collector is present, the helper registers candidates and the turn renderer supplies headings. Without a collector, preserve the current `uiParts` emission and title handling. The public return value retains its existing 20-item cap. For registration only, the per-call normalization cap is 100 (Q4); what is *displayed* and persisted per call stays 20 (§3), so D8's display caps hold. This is an interpretation of D8, flagged in Q4.

Accepted input objects may carry `aliases`; `aiCitationSchema` itself is unchanged, the candidate schema is `aiCitationSchema.extend({ aliases: z.array(z.string().min(1).max(200)).max(5).optional() })`.

### 3. Declaration and the end-of-turn part

- **`meta.cite_sources`** (new, `ai_assistant/ai-tools/meta-pack.ts`): input `{ refs: string[] }` (1–20 items, each ≤ 512 chars), `isMutation: false`, `requiredFeatures: ['ai_assistant.view']`, tags `['read', 'meta', 'citations']`. Handler resolves each ref against `ctx.citationCandidates` (via a `declare(refs)` method on the same collector): exact `ref` match first, then exact match on a candidate's record id (the segment after the last `:` for `kind: 'record'`) or an alias, accepted only when exactly one candidate matches. Returns `{ accepted: n, rejected: string[] }` to the model. Unmatched refs are never shown. Repeated calls append up to 20 unique accepted sources per turn (dedupe keeps the first position). The declaration tool is unavailable outside chat and rejects all refs if called without a ledger.
- Exposure: decided per request inside `resolveAiAgentTools`, after the policy filter, not at agent registration (`normalizeTaskPlanTool` in `agent-registry.ts:117-124` reads an agent flag and is not reusable here). Expose the registered `meta.cite_sources` in chat only when a citing tool survives filtering and the declaration tool itself appears in the effective `allowedTools` and passes the normal registry and policy checks. Add the tool to participating first-party default allowlists in the phase where their citing tools ship. An override may omit or disable it and a denied feature prevents exposure. Report `citationsEnabled: true` only when the declaration tool is exposed. Use the existing model-safe tool name for prompt guidance, stop-condition matching and client filtering. An agent can opt out with `citations: { enabled: false }` on its definition (new optional field). The client marks it internal like the task-plan tool (`useAiChat.ts:620`), so it never shows as a tool row.
- **End-of-turn emission:** `injectTaskPlanIntoStream` (`lib/task-plan-stream.ts:351`) becomes the turn stream wrapper and takes an optional `citationLedger`; all three dispatch sites (`agent-runtime.ts:2254`, `:2282`, `:2317`, including the `input.generateText` callback path) pass it. When it sees the `finish` chunk, or the upstream stream ends without one (upstream error), it first writes one additive SSE chunk `{ type: 'data-ai-citations', data: AiCitationsPartPayload }`, built by `ledger.snapshot()`:
  - `citations`: declared candidates in declaration order, full server-held objects (label/href come from tools, never from the model), ≤ 20.
  - `read`: all candidates in registration order, capped at 20 per originating tool call and 50 total; `readTotal`: the uncapped count.
  - Not emitted when the ledger is empty.
- `AiCitationsPartPayload` (shared) becomes `{ citations: AiCitation[]; read?: AiCitation[]; readTotal?: number; title?: string }` — additive optional fields.
- **Client:** `useAiChat` handles `data-ai-citations` by appending a `{ componentId: 'ai_assistant:citations', payload, key: 'turn-citations' }` part (replacing any previous one with that key). Tool-output extraction of `uiParts` stays for other components and for legacy third-party tools that still enqueue a citations part by hand.
- **Persistence:** `extractAssistantSnapshot` (`chat/route.ts:283`) also reads `data-ai-citations` and stores it as the same part on `ai_chat_messages.ui_parts`.

### 4. Prompt guidance and the optional stop (D3, D9)

- Runtime prompt section (`lib/citation-prompt.ts`, new), appended by `runAiAgentText` when `meta.cite_sources` is exposed: "Records you read are offered to the operator as sources. After deciding which records your answer presents, call `meta.cite_sources` once with their ids, in the order you mention them, in the same step as your final answer. Accepted sources appear under the answer automatically. Avoid inline citation numbers, links and raw ids. Do not cite records you did not read in this turn."
- Cheap stop: the runtime adds one custom `StopCondition` to `translateStopConditions` output for such agents: stop when the last step contains non-empty text and its only tool calls are `meta.cite_sources`. Without it, a cite call made together with the final text would trigger one more model round trip. With it, the declaration costs only its own tool-call tokens. No `toolChoice` forcing.

### 5. Identity (D6)

| Record | `ref` | Alias |
|---|---|---|
| Person | `customers:customer_person_profile:<profileId>` | customer id |
| Company | `customers:customer_company_profile:<profileId>` | customer id |
| Deal | `customers:customer_deal:<id>` | — |
| Product | `catalog:catalog_product:<id>` | — |
| Variant | `catalog:catalog_product_variant:<id>` | — |
| Category | `catalog:catalog_product_category:<id>` | — |
| Offer | `catalog:catalog_offer:<id>` | — |
| Warranty claim | `warranty_claims:warranty_claim:<id>` | claim number |
| Inbox proposal | `inbox_ops:inbox_proposal:<id>` | — |
| Time project | `staff:staff_time_project:<id>` | — |
| EUDR statement / evidence submission | `eudr:eudr_due_diligence_statement:<id>` / `eudr:eudr_evidence_submission:<id>` | — |

### 6. Links and labels from module builders (D7, D10)

Today every builder is a non-exported helper inside `search.ts` (customers `buildCustomerUrl` :374, catalog `buildProductUrl`/`buildVariantUrl`/`buildCategoryUrl` :92-110, warranty `buildClaimUrl` :115, eudr `buildRecordUrl` :82) and deal / inbox / staff URLs are inline in `resolveUrl`. Each module moves them to `<module>/lib/recordLinks.ts` (new, exported: `build<Entity>Href(id…)` and `build<Entity>CitationLabel(row)`), and `search.ts` imports them back, so search and citations share one source. Label functions mirror the presenter title expression (person: `display_name ?? preferred_name ?? first+last`; company: `display_name ?? brand_name ?? legal_name ?? domain`; deal `title`; product `title ?? sku ?? handle`; category `name ?? slug`; variant `name ?? sku`; claim `claim_number`; proposal `summary` sliced to 80; project `name`; statement `title`; evidence submission `Evidence submission {batchNumber}` ?? supplier). A shared helper `toRecordCitation({ entityId, recordId, label, href, aliases })` lives in `packages/shared/src/lib/ai/citations.ts` (no core import).

### 7. Tool coverage (D11, Q3, Q6)

| Module | Registers candidates (tag `citations`) | Records | Not candidates (reason) |
|---|---|---|---|
| search (ai-assistant) | `search.hybrid_search`, `search.get_record_context` | any indexed record (unchanged ref/label/href) | — |
| attachments | `attachments.get_document_sections` (with `includeText: true`, unchanged) | sections, with the returned section UUID as a server-held alias for the canonical attachment ref | `read_attachment`, `list_record_attachments` (no page, Q6) |
| customers | `get_person`, `get_company`, `get_deal` (+ its nested `people`/`companies`), `list_people`, `list_companies`, `list_deals`, `analyze_deals` | person, company, deal | activities/tasks/comments/addresses/tags tools (Q3); `get_settings`, `list_pipeline_stages` (config) |
| catalog | `get_product`, `get_product_bundle`, `list_selected_products`, `list_products`, `search_products`, `get_category`, `get_category_brief`, `list_categories`, `list_variants`, `list_offers`, `draft_description_from_attributes`, `extract_attributes_from_description`, `draft_description_from_media`, `suggest_title_variants`, `suggest_price_adjustment` | product, category, variant, offer | `list_prices`, `list_product_media`, `get_product_media`, `list_product_tags` (Q3); `show_stats` (aggregate); config tools |
| warranty_claims | `get_claim`, `list_claims`, `suggest_triage`, `draft_customer_reply`, `summarize_claim`, `assess_damage_photo`, `extract_proof_of_purchase` | claim | — |
| inbox_ops | `inbox_ops_get_proposal`, `inbox_ops_list_proposals` | proposal | `inbox_ops_categorize_email` (no record returned) |
| staff | `draft_client_report` | time project | `summarize_week` (aggregate by id only), `find_missing_days` (no records) |
| eudr | `list_statement_readiness`, `list_evidence_gaps`, `check_product_scope` (catalog product only) | statement, evidence submission, product | `get_compliance_overview`, `get_country_risk` (aggregate / reference) |
| any | — | — | mutations, `meta.*` (except the new cite tool's role), AO plumbing, `example.*`, OpenCode `search_get`/`search_query` |

Derived tools that return only text for a claim (`draft_customer_reply`, `summarize_claim`, `assess_damage_photo`, `extract_proof_of_purchase`) register the claim they loaded internally; where the handler does not already load the claim row, the step adds the label to the loader it already calls rather than a new query. `list_people`/`list_companies` add one scoped profile-id lookup (`findWithDecryption` with tenant + organization filters, `entity_id IN (page ids)`).

## 📝 Data Model

No new tables or columns. Changed JSON shapes, all additive:

- `ai_chat_messages.ui_parts` — the turn part payload gains optional `read` and `readTotal`.
- `ai_agent_runs.citations` (encrypted jsonb) — entries become `AiRunCitation = AiCitation & { cited?: boolean }`: declared sources first with `cited: true`, then remaining read candidates with `cited: false`, ≤ 50 total. `agent-run-capture.ts:232` uses the ledger snapshot when it emitted or captured candidates, and otherwise retains `collectRunCitations(toolResults)`; `collectRunCitations` stays exported for legacy tool outputs and AO.

## 📝 API Contracts

- **SSE (chat):** new additive chunk `data-ai-citations` with `data: AiCitationsPartPayload`, at most one per turn, emitted before `finish`. Older clients ignore unknown `data-*` chunks.
- **Tool:** `meta.cite_sources` input `{ refs: string[] }` → `{ accepted: number, rejected: string[] }`.
- **Agent definition:** `AiAgentDefinition` gains optional `citations?: { enabled?: boolean; stopAfterDeclaration?: boolean }` (both default `true`; additive).
- **Tool context:** `McpToolContext.citationCandidates?: AiCitationCandidateCollector` (additive; undefined off the chat path).
- **`GET /api/ai_assistant/ai/runs/:id`:** `citations[]` entries may carry a boolean `cited`. OpenAPI schema updated.
- No new HTTP routes.

## 📝 UI/UX

`CitationsPart` (`packages/ui/src/ai/parts/CitationsPart.tsx`) renders one block per assistant message:

1. **Sources** — `payload.citations`, numbered `[1]…` in declaration order; first 5 visible, then a `Button variant="link"` "Show more (N)" / "Show less" (`aria-expanded`, `aria-controls`). The existing per-quote "Show more" stays.
2. **Records read (N)** — `payload.read`, collapsed by default (`CollapsibleSection` from `@open-mercato/ui/backend/...` if its API fits a chat bubble, otherwise the same `Button` + `aria-expanded` disclosure), unnumbered bullets so the list is not confused with `[n]`. N = `readTotal ?? read.length`; when `readTotal > read.length`, a muted line "and K more". Shown also when Sources is empty (fallback, Q5).
3. **Legacy payload** (no `read` field): rendered exactly as today — all entries under "Sources", now with the 5/"Show more" rule.

`mergeConsecutiveCitationParts` becomes `collectMessageCitations(parts)`: merges every `ai_assistant:citations` part of the message (legacy per-tool parts and the turn part) into one block placed after the message's other parts; legacy entries count as Sources only when the message has no turn part. Strings via `useT` (`ui.ai.citations.recordsRead`, `ui.ai.citations.showMoreCount`, `ui.ai.citations.showLessSources`, `ui.ai.citations.andMore`), all locales. Styling: existing tokens only (`border-border`, `bg-muted/40`, `text-muted-foreground`), no status colours, no arbitrary sizes.

Run detail (`AiRunDetailPageClient.tsx:275-383`): when any entry carries a boolean `cited`, show Sources for true entries and Records read for false entries. Omit an empty Sources heading on fallback-only runs. Runs whose entries all omit the field retain the historical single Sources list.

No mockups accompany this spec; the layout reuses the existing Sources block, adding one truncation control and one collapsed list.

### Frontend Architecture Contract

- Server/Client boundary: unchanged — `CitationsPart.tsx`, `AiChat.tsx`, `useAiChat.ts` are already `"use client"` in `packages/ui/src/ai`; no new client files, no new providers.
- Client blob: no new dependencies; the change adds a disclosure and a slice, < 2 KB minified to the existing chat chunk.
- Hydration/interactivity: Jest/RTL tests for the 5/"Show more" toggle, the collapsed list, keyboard activation and legacy payload rendering.

## 📝 Edge Cases & Failure Scenarios

| Case | Behaviour |
|---|---|
| Model declares a ref no tool returned this turn (fabricated, or from a previous turn) | Rejected in `meta.cite_sources`, logged at debug, never shown. |
| Model declares a bare id matching two candidates (e.g. same UUID across kinds) | Rejected as ambiguous. |
| Model does not call `meta.cite_sources` | Part has empty `citations` and full `read`; operator sees "Records read (N)" only. |
| Model calls `meta.cite_sources` before reading anything | Everything rejected; it may call again later; positions follow the accepted order. |
| Upstream model/stream error mid-turn | Wrapper emits the part when the upstream ends without `finish`, if the ledger is non-empty and the writer is still open. Persistence stores what it saw. |
| Client aborts (closes the tab / stop button) | Nothing more can be written to the closed stream; no part. Run capture still records the ledger snapshot. |
| Model writes interim text, cites, and meant to continue reading | The stop condition ends the turn. Mitigated by the prompt ("cite in the same step as your final answer") and by the condition requiring that `meta.cite_sources` is the step's only tool call. An agent that sees this can disable it with `citations: { stopAfterDeclaration: false }`. |
| Tool throws after registering candidates | The dispatcher discards the candidates that call registered (the ledger stages each call's registrations and commits them only when the call succeeds), so a failed call adds nothing to either list. |
| Label missing (tool row lacks the title field) | `label ?? ref` fallback, as today. |
| Href unsafe | Dropped by `isSafeHref` (unchanged). |
| Third-party tool still enqueues a hand-built `ai_assistant:citations` part | Still rendered (legacy path), counted as Sources only when the turn has no turn part. Violates the existing MUST rule; documented. |
| Ledger overflow (> 200) | Further candidates ignored, one warning per turn; declarations of ignored records are rejected. |

## 📝 Risks & Impact Review

- **Tenant / scope:** candidates come only from tool results already produced under the caller's tenant, organization and features; the model can only select among them; label/href are server-held. The new list-tool profile lookup filters by `tenant_id` and `organization_id`. A citation therefore never references a record the caller could not read. Target pages enforce their own ACL. Risk: low.
- **Behaviour change for `emitCitations` callers (BC):** third-party tools keep their existing emission behavior unless they opt into the collector. Opted-in chat tools move to "Records read unless declared". Documented in `UPGRADE_NOTES.md` and `citations.mdx`; the frozen component id `ai_assistant:citations` is unchanged; payload changes are additive. Exported types gain optional fields only. `mergeConsecutiveCitationParts` stays exported as a deprecated wrapper around `collectMessageCitations` for one minor version.
- **Model compliance:** weaker models may skip the declaration. Impact is graceful (fallback list). Measured by the deterministic test plus a manual check on the default provider.
- **Token cost:** goes down for search turns (citations leave tool output); up by one short tool call per answering turn that read records.
- **Rollback:** after reverting the release, old code ignores `read`: turns with declared sources show those sources only, and fallback-only turns (`citations: []`) show no sources block. Messages stored before this change are unaffected. Acceptable for a rollback window; called out so nobody mistakes it for data loss (the part is still stored).

## 📝 Delta

### Capability: ai-chat-sources

#### MODIFIED Requirement: Tool-emitted citations are shown under the answer
The system SHALL show under an assistant answer, as numbered Sources, only the records the model declared through `meta.cite_sources` that a tool returned in the same turn, and SHALL present a collapsed "Records read (N)" list subject to §3 display caps.

##### Scenario: Search with many hits, answer about one
- WHEN `search.hybrid_search` returns 15 deals and the model declares one of them
- THEN Sources shows exactly that deal with its title and `/backend/customers/deals/<id>` link, and "Records read (15)" is collapsed below it

Frozen by: `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/citations.test.ts`

#### ADDED Requirement: Sources are grounded in the turn's reads
The system SHALL never show as a Source a record that no tool returned in the same turn, whatever refs the model declares.

##### Scenario: Fabricated ref
- WHEN the model declares `customers:customer_deal:<uuid-not-read>` and one ref that `customers.get_deal` returned
- THEN only the returned deal is shown and the tool result lists the other ref as rejected

#### ADDED Requirement: Read records are the fallback
The system SHALL show the collapsed "Records read (N)" list when the model declares nothing.

##### Scenario: No declaration
- WHEN `customers.get_person` returns Jan Kowalski and the model answers without calling `meta.cite_sources`
- THEN no Sources list is shown and "Records read (1)" contains Jan Kowalski linking to `/backend/customers/people-v2/<customerId>`

#### ADDED Requirement: Domain reads offer their records
The system SHALL register every record returned by the candidate tools in §Tool coverage with the search entity id, presenter label and module URL.

##### Scenario: Same record from two tools
- WHEN `search.hybrid_search` and `customers.get_deal` both return deal D and the model declares D
- THEN Sources shows one entry for D

#### ADDED Requirement: Long source lists are truncated
The system SHALL show the first 5 Sources and a "Show more (N)" control for the rest.

##### Scenario: Seven sources
- WHEN the turn part has 7 declared citations
- THEN 5 are visible and "Show more (2)" reveals the other 2

## 📋 Phasing

- **Phase 1 — Grounded two-level sources (ai-assistant, shared, ui).** Ledger, `emitCitations` semantics, `meta.cite_sources`, end-of-turn part, persistence, renderer, run detail, prompt section, stop condition. Opt the existing `search.*` and `get_document_sections` emitters into the new semantics and update participating default agent allowlists. Ships alone.
- **Phase 2 — Module coverage (core).** `recordLinks.ts` per module, candidate registration in the tools of §7, removal of per-agent source sentences, docs. Each module is its own step and can ship as its own PR; the fresh-context review suggested splitting Phase 2 into a follow-up spec, which remains an option (Q9).

## 📋 Implementation Plan

### Phase 1

1. **Characterize** — extend `lib/__tests__/citations.test.ts` and `packages/ui/src/ai/citations/__tests__/registry.test.ts` to pin today's behaviour (emit enqueues a part; consecutive parts merge into one Sources list). Run green, commit alone.
2. Shared: `AiCitationCandidate`, candidate schema, `citationCandidates` on `McpToolContext`, `toRecordCitation`, payload type fields, `emitCitations` registers (cap 100), `@deprecated` on `title`. Update step-1 tests to the new behaviour.
3. ai-assistant: `lib/citation-ledger.ts` (register/declare/snapshot, caps, aliases, ambiguity) with unit tests; wire into `resolveAiAgentTools` and `freshContext`.
4. `meta.cite_sources` tool; per-request exposure in `resolveAiAgentTools` (`citations` tag after the policy filter, `citations.enabled` opt-out); runtime prompt section; custom stop condition with `citations.stopAfterDeclaration` opt-out. Unit tests for exposure, opt-out, per-call staging on tool failure, and the stop condition.
5. Stream wrapper emits `data-ai-citations` before `finish` or when upstream ends early and the writer is open; `extractAssistantSnapshot` persists it; run capture uses the ledger snapshot with `cited`. Add `search.*` tools to the `citations` tag.
6. **Grounding test (the brief's required proof)** — `lib/__tests__/agent-runtime.citations.test.ts` with `MockLanguageModelV2` through `runAiAgentText` and a stub tool that calls `emitCitations` for records A, B, C: (a) model declares B and a never-read ref X → stream part `citations = [B]`, `read = [A, B, C]`, X rejected; (b) model declares nothing → `citations = []`, `read = [A, B, C]`; (c) declaration in the final-text step ends the loop without another model call.
7. UI: `useAiChat` handles `data-ai-citations` and marks `meta.cite_sources` internal; `collectMessageCitations`; `CitationsPart` two levels, 5/"Show more", legacy rendering; i18n keys in all locales; run detail split. RTL tests.
8. Integration: extend `TC-AI-CITATIONS-020` (provider-free) with an imported conversation whose assistant message has a turn part (2 sources + 7 read): asserts Sources numbering, collapsed "Records read (7)", expand, and a legacy part still rendering; run detail with `cited` entries. Verify fallback-only runs with explicit false flags and historical runs with no flags. Add deterministic coverage for the attachment UUID alias, for a rejected ref preceding an accepted ref, and for disabled, omitted and feature-denied declaration tools. The live-LLM case declares via `search.hybrid_search` and asserts Sources match accepted declarations, including a declared record beyond the Records read display cap.
9. Docs: `citations.mdx` (new semantics, `meta.cite_sources`, MUST rules: emit only through `emitCitations`, cite only returned records, no hand-built parts), `packages/ai-assistant/AGENTS.md` line, `UPGRADE_NOTES.md`.

### Phase 2

1. Per module (customers, catalog, warranty_claims, inbox_ops, staff, eudr): extract `lib/recordLinks.ts`, make `search.ts` import it; existing search tests stay green (no URL change).
2. customers: candidates in `get_person`/`get_company` (profile id ref + customer id alias), `get_deal` (+ nested people/companies), `list_*` with the scoped profile lookup, `analyze_deals`; tag tools `citations`; unit tests per tool asserting ref/label/href.
3. catalog: the tools in §7; unit tests.
4. warranty_claims, inbox_ops, staff, eudr: the tools in §7; unit tests.
5. Remove per-agent source sentences (customers `ai-agents.ts:163-164`, catalog `ai-agents.ts:187-188`); keep domain guidance like "cite claim numbers" only where it is about wording, not links.
6. Integration: `TC-AI-CITATIONS-021` live-LLM (skipped without provider): Account assistant, `customers.get_person` on a fixture person → message has Jan Kowalski under Sources or Records read with `/backend/customers/people-v2/<id>`; cleanup in `finally`.
7. **Archive the Delta** into `.ai/specs/capabilities/ai-chat-sources.md`.

### Integration coverage

| Path | Test |
|---|---|
| `POST /api/ai_assistant/ai/chat` (SSE `data-ai-citations`, persistence) | Phase 1 step 6 (unit, deterministic), step 8, Phase 2 step 6 |
| `GET /api/ai_assistant/ai/runs/:id` (`cited`) | Phase 1 step 8 |
| Chat UI Sources / Records read | Phase 1 step 8 |
| Run detail page | Phase 1 step 8 |

## Final Compliance Report — 2026-12-03

| Rule | Status |
|---|---|
| Tenant/org scoping (root AGENTS.md) | Pass — candidates only from scoped tool output; new lookup scoped |
| Shared must not import core | Pass — shared holds types/helpers; builders live in each module |
| BACKWARD_COMPATIBILITY: frozen `ai_assistant:citations` id, exported types additive, deprecated bridge for `mergeConsecutiveCitationParts` | Pass |
| No hand-built citation parts; `isSafeHref` kept | Pass |
| i18n, DS tokens, dialog/aria rules | Pass (no dialog; disclosure buttons carry `aria-expanded`) |
| Integration tests ship with the feature | Pass — listed above |
| Generated files untouched by hand | Pass |

## Changelog

### 2026-12-03
- Initial spec from the product-owner brief; autonomous defaults Q1–Q9.
- Fresh-context review fixes: per-call staging, per-request exposure instead of registry-time, three wrapper dispatch sites, honest abort and rollback behaviour, stop-condition opt-out, D8 interpretation flagged.
- Specification review fixes: declaration-tool policy, section identifiers, source numbering, and fallback-only run details.
