# Agent Orchestrator — Taxonomy, Action Vocabulary & Caseload

Reference extracted from `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`.
Specs: `.ai/specs/enterprise/agent-orchestrator/2026-08-11-agent-taxonomy.md`.

## Agent Taxonomy

Two vocabularies, deliberately separate — conflating them is what the taxonomy spec fixed.

| Vocabulary | Where it lives | Values |
|---|---|---|
| **`agentType`** — an AUTHORING declaration: what the agent is FOR | `defineAgent({ agentType })` → `AgentRegistryEntry.agentType` → `agent_runs.agent_type` (nullable) | `researcher` · `decision_maker` · `action` |
| **`resultKind`** — the RUNTIME fact: what came back | `defineAgent({ result: { kind } })`, `OUTCOME.md` frontmatter, `agent_runs.result_kind` | `research` (`{ kind, data }`) · `proposal` (`{ kind, proposal }`) · `artifact` (`{ kind, artifacts[], summary? }`) |

- The two MAY disagree — a `decision_maker` that found nothing returns a `research`-shaped result. That is a finding, not a crash; never assert equality between them.
- `agentType` is NOT structural: `decision_maker` and `action` return the SAME `{ options[], rationale? }` envelope. What the type buys is a property an agent has BEFORE it runs — listable, filterable, and assertable in an eval.
- **The RESULT kind is `research` (unification spec §7); the authoring type stays `researcher`, and so does the workflow outcome handle `outcome:researcher` and the disposition envelope kind.** Three vocabularies, deliberately not sharing a spelling where they would be confusable. `research`/`proposal` replaced `informative`/`actionable` as wire values in `agent_runs.result_kind` and `OUTCOME.md` `kind:`. `actionable` did NOT split into the two proposing types: a runtime result kind cannot know an authoring fact, so ONE kind means "a proposal came back". `__tests__/agent-taxonomy-rename.test.ts` fails if either retired word reappears as a wire value.

### The three result kinds

`research` enriches the workflow's context, `proposal` states an intent someone disposes, and `artifact` produces a file. All three are typed results the WORKFLOW decides what to do with — an agent never writes to workflow state itself, which is what keeps parallel branches safe.

- **`artifact` has a FIXED envelope** and its `OUTCOME.md` declares NO JSON block: the same shape describes a drafted email and a risk report, so a per-agent schema would only let two agents disagree about what an artifact is. The bytes live in the `agent_run_artifacts` file plane (stored, hashed, encrypted); the result carries references.
- **`artifact` routes onto the `researcher` outcome handle**, like `none_proposed`. The five handles are a vocabulary of DECISIONS; producing a document is not one, and a sixth handle would fan every agent node on the canvas to say nothing new about governance.
- `agentType` is unchanged and still the AUTHORING declaration — an `action` agent may perfectly well return an artifact.

## Action Vocabulary

```text
effective = (listWorkflowSafeCommands() ∪ workflowActivityTypes()) ∩ agent.allowedActions
```

- The union is the OUTER limit — effects the platform already runs under its own per-tenant, feature-checked gates. An action agent introduces **no new effect surface**.
- `allowedActions` on the agent definition **narrows only, never widens**. An entry naming something outside the catalogue is DROPPED with a `logger.warn` at registration (`narrowAllowedActions` in `lib/runtime/actionVocabulary.ts`), because a silently-dropped permission reads as a granted one. Omitting it means "the catalogue"; an EMPTY list after narrowing means "nothing".
- Narrowing runs at the END of the registry load (`ensureAgentsLoaded`), not inside the synchronous `defineAgent`: the catalogue lives in core `workflows`, an OPTIONAL peer reachable only through a dynamic import. An UNAVAILABLE catalogue leaves the declaration untouched rather than emptying it — the disposition-time check already fails closed.
- **Checked AGAIN before the effect** (`executeProposal` → `isEffectWithinVocabulary`), never only at registration: an agent registered before a tenant revoked a safe command must not have a stale proposal execute.
- The `action_vocabulary` eval scorer makes the same violation VISIBLE — a blocked effect leaves nothing an operator would look at, and an agent that keeps proposing what it may not run is a prompt defect.
- On the wire (`GET /agents`, `GET /agents/:id`), `allowedActions: null` means NO narrowing was declared (the whole catalogue); an EMPTY array means nothing survived the intersection. Render them differently — collapsing the two shows a fail-closed agent as permissive. Same rule for `agentType: null` = undeclared, never `researcher`.

## Disposing an Option Set (Caseload Surfaces)

- **NEVER derive the option a verdict runs.** `selectedOptionId` is what the human picked. A **disposed** proposal replays its own `selected_option_id`; a **single-option** proposal preselects it (no choice exists); a **multi-option** proposal preselects NOTHING and Approve/Edit stay disabled. `leadProposalOption` is for ranking and display only — it MUST NOT reach a dispose body (`__tests__/caseload-option-set.test.tsx` fails if it reappears in either caseload page).
- The ranked set renders through the `ProposalOptionList` client island (a `radiogroup` with arrow/Home/End roving selection) — in the queue's decision pane and inside `ProposalCard`. `DataTable` stays the queue LIST; the option set is not a table. Reason dialogs go through the `DisposeDialog` island (Cmd/Ctrl+Enter submits, Escape cancels) so the queue and the detail page cannot drift.
- **One disposition→status mapping:** `components/proposalCaseStatus.ts`. It is EXHAUSTIVE and its default arm is `unknown`, never `approved` — `none_proposed` is the agent's own terminus (neutral badge + an EmptyState saying so), not a verdict anyone gave. It appears in the caseload `all` segment; do not hide it again.
- `auto_disposition_block: 'near_tie'` MUST be EXPLAINED wherever the proposal renders (queue pane, proposal card, trace) — silence reads as "the threshold simply was not met". An auto-approval carries `disposition_rule = 'threshold'` and no `disposition_by_user_id`, so render it as a rule, not as a user.
- An operator EDIT applies to the SELECTED option only (`deriveActionEdits(payload, selectedOptionId)` → `replaceOptionActions`); every other option, both rationales, and the confidences survive verbatim, because an override is a training signal only while the rest of the agent's testimony does.
