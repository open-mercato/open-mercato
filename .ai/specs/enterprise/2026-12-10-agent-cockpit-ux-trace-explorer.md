# Agent cockpit UX: trace explorer, agent workspace and registry polish

## 📝 TLDR
Operators debugging an agent today scroll a single long trace page where the span
timeline, tool calls, model calls and output live in separate cards that do not
know about each other. This change turns the trace page into a **trace explorer**
(span tree ⇄ waterfall timeline, with a span detail panel holding Details / Input /
Output), compacts the run header into a metric strip, and polishes the Agents
registry, the Agent workspace (instructions read/source view, recent runs, honest
run outcomes) and the Traces list. Inspiration: the trace and agent views of
open-source agent studios (Mastra Studio, Langfuse), adapted to the Open Mercato
design system. No API, schema or contract change.

## 📝 Problem Statement
- The trace page answers "what happened in this run" only after scrolling through
  ~10 cards. Spans are a flat list although the API returns the hierarchy
  (`parentSpanId`: llm step → tool calls).
- The relationship between a span and its tool call (`toolCalls[].spanId`) is not
  used: request/response of a tool lives in a different card than its bar.
- A long system prompt renders as a monospace block; headings and lists written in
  Markdown are unreadable.
- The Activity tab labels every research run (no proposal) as `Pending`, which
  reads as "still waiting" for a run that finished long ago.
- The Agents registry and Traces list show raw agent ids where a label exists.

## 📝 Proposed Solution
UI-only, inside `packages/enterprise/src/modules/agent_orchestrator`:

1. **Span tree model** — `lib/trace/spanTree.ts` (pure, unit-tested): builds a
   tree from `SpanView[]` (parent links, orphans re-attached to the run root,
   stable start/sequence ordering), flattens it respecting collapsed nodes and a
   name filter that keeps ancestors of matches.
2. **Trace explorer** — `components/trace/TraceExplorer.tsx` replaces the
   *Execution timeline* and *Tool calls* cards. Left: searchable span tree with a
   Tree / Timeline toggle (`SegmentedControl`); timeline mode reuses the honest
   piecewise geometry from `lib/trace/spanTimeline.ts` (compressed gaps stay
   announced). Right: detail panel of the selected span — *Details* (kind, model,
   provider, finish reason, timing, tokens, identifiers with copy, raw
   attributes), *Input* / *Output* (run input/output for the root, tool
   request/response with the existing offloaded-artifact expander for tool spans,
   LLM step content through the existing content-gated `LlmStepPanels`).
3. **Run header strip** — the 8-tile stat grid becomes one compact strip
   (started, duration, tokens in/out, cost, tool calls, confidence, runtime); the
   title shows the agent label and links to the agent workspace.
4. **Agent workspace** — Instructions get a Read (Markdown) / Source toggle;
   tools show a count; Overview gains a *Recent runs* list linking to traces;
   Activity shows research runs as `Completed` and opens Traces pre-filtered to
   the agent.
5. **Registry + Traces list** — agent description under the name; Traces list
   shows the agent label (id as secondary text) and token usage.

Alternatives considered: a third-party trace viewer (rejected: new dependency,
no DS tokens, would bypass the content-capture ACL) and a new `/runs/:id/tree`
endpoint (rejected: the hierarchy is already in the run detail payload).

## 📝 Architecture
All changes are client components and one pure library. Data comes from the
existing `GET /api/agent_orchestrator/runs/:id`, `/runs`, `/agents`,
`/agents/:id`. Content of LLM steps keeps going through `LlmStepPanels`, which
already enforces the content-view permission and offload states.

## 📝 UI/UX
- Explorer keyboard: ↑/↓ move the selection in the tree, ←/→ collapse/expand,
  the selected row is `aria-selected` in a `role="tree"`.
- Span kinds keep the DS tokens already used by the timeline legend
  (`brand-violet` llm, `accent-indigo` tool, muted system).
- Panels stack vertically below `lg`.

## 📝 Edge Cases & Failure Scenarios
- No spans (opencode runs without trace, ingest pending): explorer shows the
  existing *no spans* copy; the run root still exposes input/output.
- A parent id that does not resolve (partial ingest) attaches the span to the
  root instead of hiding it.
- Content not captured / no permission: Input/Output tabs of LLM spans show the
  existing gated messages from `LlmStepPanels`.

## 📝 Risks & Impact Review
No contract surface changes (routes, events, i18n keys only added, spot ids
unchanged). Source-text tests that pinned markup to `backend/traces/[id]/page.tsx`
move with the code to the explorer component.

## 📋 Phasing
Each step is one commit and leaves the app working.

## 📋 Implementation Plan
1. `lib/trace/spanTree.ts` + unit tests.
2. `TraceExplorer` (tree, timeline, detail panel) wired into the trace page,
   replacing the timeline and tool-call cards; tests moved.
3. Compact run header strip with agent label link.
4. Agent Configuration: instructions Read/Source, tool count.
5. Agent Activity: `Completed` outcome for research runs, filtered Traces link.
6. Agent Overview: recent runs card.
7. Agents registry: description under the agent name.
8. Traces list: agent label + id, tokens column.
9. Fleet overview: agents with no runs in the window fold behind a
   "Show N idle agents" toggle in the Agent trust panel.

## Changelog
- 2026-12-10: Spec written; implementation follows step by step on the demo branch.
- 2026-12-10: Steps 1–9 implemented, one commit per step (e2987b9bd0 … aaab2db8a1);
  step 7 also adds Tools and Avg duration columns to the registry.
