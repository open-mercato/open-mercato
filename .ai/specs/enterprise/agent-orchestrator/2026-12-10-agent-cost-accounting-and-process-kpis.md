# Agent cost accounting, model pricing catalog and process goals/KPIs

## 📝 TLDR

Operators cannot tell what an agent run or a whole business process costs. Today, `agent_runs.cost_minor` is computed from a six-model table in code. It is rounded to whole cents, so a typical run costs `0`. It ignores cache, reasoning, context-tier and service-tier pricing. Any model outside the table (the demo runs `gpt-6.1-sol`) gets no cost at all.

**Proposed:**
- a versioned, multi-meter **model price catalog**, synced from LiteLLM (primary) and models.dev (cross-check), with tenant overrides that take precedence;
- a provider-agnostic **usage normalizer** and a pure integer **cost calculator** that stores a per-meter breakdown and the pricing version on every run;
- **cost statistics** (total, average, p50/p95, per case) on the agent, trace, process and overview surfaces;
- **business goals and KPIs** on process definitions, chosen from a predefined indicator catalog with targets and thresholds, monitored automatically. They are tied to domain value (claim value, refunds avoided), so a process shows whether its AI cost is worth it.

Generic in `agent_orchestrator`. Apps only configure KPIs and value links.

## 📝 Problem Statement

1. **Cost is wrong or missing.**
   - `computeCostMinor` rounds to cents, so a run of 3k input and 400 output tokens on a mini model rounds to 0.
   - Unknown models get `null`. The live demo model `gpt-6.1-sol` is not in `DEFAULT_PRICING`.
   - Cache read/write, reasoning, context tiers above 200k/272k, and batch/flex/priority tiers are not modelled.
2. **Usage is reported differently by each provider.**
   - OpenAI `prompt_tokens` includes cached tokens.
   - Anthropic `input_tokens` excludes them and splits cache creation into 5m and 1h.
   - Gemini includes cached tokens in `promptTokenCount` and reports thoughts separately.
   - Without a normalizer, cache gets counted twice or not at all.
3. **Prices drift.** Prices change without notice. Overwriting a price makes historical costs unreproducible.
4. **No business view.** A process (for example "claim handling") has no stated goal and no KPIs (SLA, share closed by AI, edits per case, cost per case, end-to-end time). Nothing relates AI spend to the value of the handled case, so nobody can answer "is this AI process paying off?".

## 📝 Proposed Solution

### Pricing catalog (versioned, multi-meter)

- **A price schedule** is one immutable row per `(provider, model, effective_from, source)`. It holds a list of **price rules** (meters with optional conditions).
- **Rows are never updated.** A price change is a new row with a later `effective_from`, so historical costs stay reproducible.
- **Resolution order at time `t`**, highest first; each step takes the newest row with `effective_from ≤ t`:
  1. tenant `override` row;
  2. global `litellm` row (synced);
  3. global `models_dev` row (only when LiteLLM lacks the model);
  4. the built-in dated snapshot shipped in code. It keeps working offline and on first boot.
- **Model id matching** reuses today's tolerant matching (exact, after `provider/`, date-suffix stripped) and adds region prefixes for Azure/Bedrock (`azure/eu/gpt-6.1-sol`).
- **Overrides** hold negotiated discounts, regional prices (Bedrock/Vertex/Azure) and models that the public repositories don't list yet.

```ts
type Meter = 'input' | 'cache_read' | 'cache_write_5m' | 'cache_write_1h'
  | 'output' | 'reasoning' | 'input_audio' | 'output_audio' | 'request'
interface PriceRule {
  meter: Meter
  usdPerMillion: string                // decimal string, never float
  when?: { minPromptTokens?: number; serviceTier?: 'standard'|'batch'|'flex'|'priority'; region?: string }
}
```

- **Version selection:** the newest version with `effective_from ≤ run time`, per source in precedence order. A provider-less schedule (a legacy `OM_AGENT_MODEL_PRICING` key such as `gpt-4o`) matches every provider. A run older than every catalog version is priced at the oldest catalog version (built-in, LiteLLM, models.dev, env); a tenant override never applies before its `effective_from`.
- **Rule selection, per meter:**
  - the most specific matching rule wins (tier, then context threshold, then region);
  - a context threshold applies to the **whole request** once `promptTotal ≥ minPromptTokens`;
  - `reasoning` falls back to the `output` rate when no reasoning rule exists;
  - `cache_write_*` falls back to `input` (OpenAI charges no write premium).

### Usage normalizer

- Every provider's usage is mapped to one shape: `{ inputUncached, cacheRead, cacheWrite5m, cacheWrite1h, output (excl. reasoning), reasoning, promptTotal, serviceTier }`.
- **Native runs:** the AI SDK 7 `LanguageModelUsage` already splits the counts (`inputTokenDetails.noCacheTokens/cacheReadTokens/cacheWriteTokens` and `outputTokenDetails.textTokens/reasoningTokens`). The adapter takes those and reads `raw` only for the Anthropic 5m/1h cache-write split.
- **OpenCode and ingested traces:** they get dedicated adapters for OpenAI, Anthropic and Gemini raw shapes.
- **Counts always come from the response usage, never estimated.**

### Calculator

- `computeCost(usage, schedule) → { totalPico, currency, lines: [{ meter, tokens, usdPerMillion, costPico }] }` is a pure function on integers (BigInt pico-USD; `tokens × usdPerMillion(decimal) × 10^6 / 10^6`).
- A run stores:
  - the normalized usage;
  - `pricing_version_id`;
  - the per-meter breakdown;
  - the exact cost as `MoneyColumns` (`cost_amount` numeric, `cost_currency_code`, `cost_currency_decimal_places`), converted from the engine's integer micros at the command boundary with the tenant's resolved currency (`resolveCurrency`). When the tenant cannot use the price currency (USD), the cost stays in the breakdown and `cost_minor` only. Aggregations read `round(cost_amount * 1e6)` as micros;
  - the legacy `cost_minor`, still written (round half up) for backward compatibility.
- `nativeTraceCapture` per-step `om.cost.micros` uses the same calculator.

### Sync job and review queue

- A daily worker fetches LiteLLM `model_prices_and_context_window.json` and models.dev `api.json`. URLs are configurable through env, and the job is off when `OM_AGENT_PRICING_SYNC=off`.
- **Normalizing:** LiteLLM is per token and models.dev is per 1M; both become per-1M decimal strings. Tier and context suffixes in LiteLLM (`_above_272k_tokens`, `_batches`, `_flex`, `_priority`, `_above_1hr`) and models.dev `tiers[]` become rules.
- A new schedule row is inserted only when the rules differ from the latest row.
- **Cross-check:** meters that differ by more than `OM_AGENT_PRICING_DIFF_THRESHOLD` (default 5%) between the two sources create a `pricing_discrepancies` row (open/accepted/dismissed/outdated), shown in the review UI. Two kinds of noise are dropped: a cache meter priced 0 by one source (it does not publish that meter), and a model whose every meter differs by the same ratio (e.g. a regional surcharge), which becomes one row with meter `all`. Open rows that no longer match the latest comparison become `outdated`.
- **Review is tenant-scoped.** The discrepancy rows are global and system-managed (`open` / `outdated`, written only by the sync). A tenant's accept/dismiss decision is stored in `agent_pricing_discrepancy_reviews` for its organization, so one tenant's review never changes another tenant's queue. The effective status a tenant sees is its review status when present, else the global status.
- **Manual sync** (`POST …/pricing/sync`) only enqueues a job on the pricing-sync queue; the worker runs the global sync, so the HTTP request never runs it inline and never races the daily run.
- Network failure leaves the last known rows in place and reports through `reportError`.

### Model choice

- Reuse the existing per-agent provider/model override (`ai_agent_runtime_overrides`, `/backend/config/ai-assistant/agents`). No parallel mechanism.
- The AO agent configuration shows the effective model, its current price and a link to change it.
- The pricing page lists the models the connected providers actually serve. For OpenAI this comes from `GET /v1/models` with the configured key, server-side only, and the key is never returned. Each model is joined with its catalog price, and models without one are flagged.

### Cost statistics

`GET /api/agent_orchestrator/cost-stats?groupBy=agent|process|model|day&window=…` returns per group:
- `runs`;
- `totalMicros`;
- `avgMicros`;
- `p50Micros`, `p95Micros`, `p99Micros` (Postgres `percentile_cont`);
- `tokens`, `cacheReadShare`;
- `unpricedRuns`.

For processes, cost is summed per instance first, then percentiles are taken across instances. Shown on:
- the agent overview: KPI tiles plus the cost distribution;
- the traces list: cost column with micros precision;
- the process detail: cost of this case against the definition's p50/p95;
- a new **Costs** page: breakdown by agent, model and process, plus the trend.

### Process goals and KPIs

- `process_definitions` gains:
  - `goal` (text);
  - `kpis` (jsonb list), each `{ id, indicator, target, warnAt?, direction: 'min'|'max', window }`;
  - `value_model` (jsonb), which defines how the business value of one case is derived: `subject_value` (the instance's `subject_value_minor`), a fixed amount per completed case, or a percentage of the subject value. It also carries the label of the value ("refund avoided").
- Indicator catalog (code, extensible by modules through a registry):

| Indicator | Computed from |
|---|---|
| `sla_attainment` | share of instances completed before their SLA (process instance waiting/opened/completed timestamps; app supplies SLA via milestone or `subject_facets.slaDueAt`) |
| `ai_resolution_rate` | share of completed instances with no human-edited or rejected proposal (auto-disposed or accepted unchanged) |
| `self_service_rate` | share completed without any human disposition |
| `e2e_resolution_time` | p50/p95 opened → completed |
| `cost_per_case` | avg/p95 instance cost (micros) |
| `ai_usage` | runs and tokens per case |
| `correctness` | eval pass rate / accepted-unchanged share of proposals |
| `max_user_edits` | p95 corrections per case (`agent_corrections`) |
| `value_to_cost` | Σ value ÷ Σ AI cost (ROI multiple) |

- `kpi-snapshots` are computed on read (cached), with the same window semantics as cost stats. Each KPI shows its value, its target, a status (on track, at risk, off track) and a sparkline.
- **UI:**
  - the process definition page gets a "Goal & KPIs" section, where the KPI picker takes indicators from the catalog with sensible default targets;
  - the process list and process detail get a KPI strip plus a "value vs cost" card.
- An app seeds the goal and KPIs for its process definitions, for example a claim-handling process with value = claim value.

### What-if simulator (cache)

A pure function and a small panel on the pricing page. Inputs are prompt size, calls per TTL window, cache hit ratio and model. Output is the cost with and without cache, showing the write premium. Example: 50k prompt and 20 calls in 5 minutes at 3.00/3.75/0.30 → 3.00 USD without cache versus ≈0.47 USD with it.

## 📝 Data Model

**`agent_model_price_schedules`** (new, append-only):

| Column | Notes |
|---|---|
| `id` | uuid |
| `tenant_id` | null = global |
| `organization_id` | null |
| `provider` | varchar 64 |
| `model` | varchar 256 |
| `source` | `builtin` / `litellm` / `models_dev` / `override` |
| `effective_from` | timestamptz |
| `currency` | char 3, default USD |
| `rules` | jsonb `PriceRule[]` |
| `context_window` | int, nullable |
| `notes` | text, nullable |
| `content_hash` | dedupe on sync |
| `created_by` | uuid, nullable |
| `created_at`, `updated_at`, `deleted_at` | `deleted_at` retires an override; rows are never updated otherwise |

Index: `(provider, model, effective_from desc)` plus a tenant partial index.

**`agent_pricing_discrepancies`** (new): `id, provider, model, meter, primary_source, primary_value, check_source, check_value, diff_pct, status, detected_at, resolved_by, resolved_at, created_at, updated_at`.

**`agent_pricing_discrepancy_reviews`** (new): `id, tenant_id, organization_id, discrepancy_id, status (accepted|dismissed), resolved_by, resolved_at, created_at, updated_at`, unique `(tenant_id, organization_id, discrepancy_id)`. Setting a discrepancy back to `open` deletes the row.

**`agent_pricing_watched_models`** (new): `id, tenant_id, organization_id, provider, model, created_by, created_at, updated_at`, unique `(tenant_id, organization_id, provider, model)`. A star on a catalog row; hard-deleted on unstar.

**`agent_runs`** (additive):
- `cost` as `MoneyColumns` (`cost_amount` numeric, `cost_currency_code` text, `cost_currency_decimal_places` int), nullable;
- `pricing_version_id` uuid, nullable;
- `usage_detail` jsonb, nullable: the normalized usage plus `serviceTier`;
- `cost_breakdown` jsonb, nullable.

**`process_definitions`** (additive): `goal` text, `kpis` jsonb (default `[]`), `value_model` jsonb.

**`process_instances`** (additive): `cost` as `MoneyColumns` (the exact sum of the runs' costs, rolled up like `cost_minor`) and `completed_at` timestamptz, if not already present.

No PII. Price data is global, non-tenant reference data. Tenant overrides are scoped by `tenant_id`.

## 📝 API Contracts

| Endpoint | Behaviour |
|---|---|
| `GET /api/agent_orchestrator/pricing/models?provider=&q=` | Effective catalog for the tenant: the current schedule per model with `source`, `effectiveFrom` and rules. `available` marks models listed by the connected providers. |
| `GET /api/agent_orchestrator/pricing/models/:provider/:model/history` | All versions. |
| `POST /api/agent_orchestrator/pricing/overrides` | `{ provider, model, rules, effectiveFrom?, notes? }` creates a new override version. Feature `agent_orchestrator.pricing.manage`. |
| `DELETE /api/agent_orchestrator/pricing/overrides/:id` | Retires the override (soft delete); the next source takes over. |
| `GET /api/agent_orchestrator/pricing/discrepancies` and `PATCH …/:id` | Lists discrepancies with the caller's effective (tenant-reviewed) status; PATCH sets the caller's `{ status }` (accepted, dismissed, or open to clear the review). |
| `POST /api/agent_orchestrator/pricing/sync` | Enqueues the global sync on the pricing-sync queue (manage feature); returns 202. |
| `GET /api/agent_orchestrator/cost-stats` | See above. Feature `agent_orchestrator.view`. |
| `GET /api/agent_orchestrator/process-definitions/:id/kpis?window=` | KPI snapshot. |
| Process definitions CRUD | Accepts `goal`, `kpis`, `valueModel` (zod-validated). |
| Runs list and detail | Expose `cost_amount`, `cost_currency_code`, `pricing_version_id`, `usage_detail`, `cost_breakdown` (additive). Executions list exposes `cost_amount`, `cost_currency_code`. |

## 📝 UI/UX

- **Settings → Agents → Model pricing.** The default scope is **Tracked**: watched (starred) models, models used in the last 30 days, tenant overrides and agent default models. It loads only those model ids, so it skips the full multi-source catalog (about 120 ms instead of about 830 ms warm); All / Available / Used stay for search. A DataTable of models (provider, model, input, cached input, output, context tier, source badge, effective date, available marker). A row opens a drawer with the meter table, version history and "Add override" (a CrudForm that writes a new version). A discrepancy banner links to the review list. A "Sync now" button. The cache simulator is a collapsible card.
- **Cost display.** A shared `formatCostMicros` shows sub-cent values (`$0.0071`). A tooltip shows the per-meter breakdown and the pricing source/version. Unpriced runs show "—" with a hint and a link to add a price.
- **Agent overview.** Cost tiles: total, average per run, p95 per run, cost per proposal.
- **Process detail.** A "Cost & value" card: case cost against the p50/p95 of this process, case value, and value÷cost.
- **Process definition.** A "Goal & KPIs" section: a goal textarea, a KPI list with an indicator picker, a target/threshold input and a status preview.
- **Processes list.** KPI strip per definition.

## 📝 Edge Cases & Failure Scenarios

- **Unknown model:** cost stays null, `unpricedRuns` is counted, and the UI links to add an override. A later override does not rewrite stored costs. The `agent_orchestrator recompute-costs` CLI recomputes on demand, from a date and per model.
- **Missing cache details** (legacy runs, OpenCode without details): the whole input is treated as uncached. The cost is marked as an estimate (`usage_detail.estimated = true`).
- **Sync source down, or a malformed entry:** skip it, keep the last rows, and report via `reportError`.
- **Both sources missing a model:** only builtin or override rows apply.
- **Currency:** the catalog is USD. `OM_AGENT_COST_CURRENCY` keeps its meaning for labels. No FX conversion in this spec.
- **Percentiles:** a window with fewer than 5 priced samples shows the values with a "low sample" hint (cost tiles, the Costs table, the KPI panel and the case Cost & value card).

## 📝 Risks & Impact Review

- **Additive schema only.** `cost_minor` keeps being written, and the env override `OM_AGENT_MODEL_PRICING` stays (mapped to an in-memory override layer under tenant overrides). No contract surface is removed.
- **Outbound HTTP** to GitHub raw and models.dev from the worker. It can be disabled and the URLs configured. Air-gapped deployments rely on the built-in snapshot.
- **The built-in snapshot size** is limited to chat models from the major providers (a few hundred KB of JSON). It is regenerated with `yarn mercato agent_orchestrator pricing:snapshot`.

## 📋 Phasing

1. **Cost core:** pricing types, normalizer, calculator, built-in snapshot, schedule entity, resolver; runner and trace capture write micros, breakdown and version; recompute CLI; micros display.
2. **Pricing UI and model availability:** pricing API, settings page, overrides, history, provider model list, AO link to the model override.
3. **Cost statistics:** cost-stats API, agent overview tiles, Costs page, process cost-and-value card.
4. **Goals and KPIs:** definition fields, indicator registry, KPI snapshot API, definition editor section, process KPI strip, an example app configuration.
5. **Sync and review:** daily sync worker (LiteLLM + models.dev), discrepancy queue, cache what-if simulator.

## 📋 Implementation Plan

**Phase 1**
- 1.1 `lib/pricing/types.ts`, `usageNormalizer.ts`, `costCalculator.ts` plus unit tests: the OpenAI, Anthropic and Gemini usage cases, the context-tier switch, reasoning fallback, and the 50k×20 cache example.
- 1.2 `lib/pricing/sources/litellm.ts` and `modelsDev.ts`: pure parsers to `PriceSchedule`, with tests on fixture excerpts.
- 1.3 `data/builtin-pricing.json` (dated snapshot) plus the `pricing:snapshot` CLI.
- 1.4 The `AgentModelPriceSchedule` entity and the `agent_runs`/`process_instances` columns, plus the migration.
- 1.5 `lib/pricing/priceResolver.ts`: override, then litellm, then models_dev, then builtin, then env, with a request-level cache.
- 1.6 Native runner and trace capture: per-step usage details, then normalize, cost, and persist.
- 1.7 `recompute-costs` CLI; process projection sums the runs' `MoneyColumns` costs.
- 1.8 UI: `formatCostMicros` wherever run or process cost is shown.

**Phase 2**
- 2.1 Pricing API routes, ACL feature `agent_orchestrator.pricing.manage`, OpenAPI.
- 2.2 Provider model listing service (OpenAI `/v1/models`, plus the registry's curated lists).
- 2.3 Pricing settings page and override drawer.
- 2.4 AO agent configuration: effective model, price, and a link to the ai-assistant agent model settings.

**Phase 3**
- 3.1 Cost-stats query service and API (percentiles in SQL), plus tests.
- 3.2 Agent overview cost tiles and the Costs page.
- 3.3 Process detail "Cost & value" card.

**Phase 4**
- 4.1 Definition fields and validators; the indicator registry with built-in indicators.
- 4.2 KPI snapshot service and API, plus tests per indicator.
- 4.3 Definition editor "Goal & KPIs" section and the process list/detail KPI strip.
- 4.4 An example app seeds the goal, KPIs and value model (demo only, not shipped).

**Phase 5**
- 5.1 Sync worker and schedule; discrepancy entity and review UI.
- 5.2 Cache simulator function and panel.

Integration coverage: pricing API (list, override, history, retire), cost-stats API, KPI snapshot API, and the process detail shows run cost and agent runs.

## Implementation Status

| Phase | Status | Notes |
|---|---|---|
| 1 Cost core | Done | Micros cost, breakdown and pricing version on runs; `recompute-costs` and `pricing-snapshot` CLI. |
| 2 Pricing UI | Done | Catalog page, overrides, history, provider listings; agent header and configuration show the effective model and price per 1M. |
| 3 Cost statistics | Done | Cost-stats API, agent tiles, Costs page, case Cost & value card, low-sample hint. |
| 4 Goals and KPIs | Done | Definition goal/KPIs/value model, snapshot API, editor drawer, list KPI strip. App seeding stays in demo apps. |
| 5 Sync and review | Done | Daily sync worker, discrepancy queue with noise rules, cache simulator, tracked/watched catalog view. |

Open: integration specs `TC-AGENT-COST-001..003` are written but not yet run — enterprise spec discovery in the Playwright config does not pick them up.

## Changelog

- 2026-12-11 (review fixes): run and process costs persist as `MoneyColumns` instead of `cost_micros` (migration `Migration20261211120000` backfills and drops the bigint columns); discrepancy review is tenant-scoped (`agent_pricing_discrepancy_reviews`) and the manual sync only enqueues; provider-less env prices match every provider; runs older than the catalog fall back to the oldest catalog version; catalog usage is scoped to the organization; KPI case facts no longer drop the newest cases and the definitions list loads KPI facts in a constant number of queries; new routes use the dispatcher's `ctx.auth`.
- 2026-12-11: Phases 2.4, 4.3 and 5 implemented. Added the low-sample hint, discrepancy noise rules (zero cache meter, uniform ratio → meter `all`) and the Tracked catalog scope with `agent_pricing_watched_models` (`POST`/`DELETE /api/agent_orchestrator/pricing/watched`).
- 2026-12-10: Spec drafted; phases 1–4.2 implemented.
