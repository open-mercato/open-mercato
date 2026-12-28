---
name: om-create-opencode-agent
description: Scaffold a NEW file-defined OpenCode agent for the Open Mercato Agent Orchestrator (the agent assembled from an agents/<id>/ directory of Markdown files; it runs on the native agent runtime by default — OpenCode only for `artifact` agents — and from the Playground). Creates AGENT.md + OUTCOME.md (+ optional skills/, sub-agents/, tools/), enforces the propose-only hard gates, runs `yarn generate`, and verifies the agent entered the committed manifest. Run this skill IN CLAUDE (it writes the files); the agent itself runs later in the app. Triggers on "/om-create-opencode-agent", "stwórz agenta opencode", "scaffold opencode agent", "dodaj file-defined agenta", "nowy agent na OpenCode", "create a Playground agent". NOT for the in-process `defineAgent`/`ai-agents.ts` path or `<AiChat>` embedding — use `om-create-ai-agent` for that.
---

# Create an OpenCode file-defined agent

Scaffolds a **propose-only, file-defined agent** for the `agent_orchestrator` (enterprise)
module, runnable from workflows and the backend **Playground**. The agent is a directory of
plain-text files — most of it is human-readable Markdown, not code.

You (Claude) run this skill to **write the files + regenerate the manifest**. The finished
agent **runs later in the app**, never in Claude: on the **native** runtime by default
(`lib/sdk/fileAgentNative.ts` → `resolveFileAgentRuntime`). Only an `artifact` agent (writes
files to `out/`) runs on **OpenCode**, plus every file agent when the deprecated
`OM_AGENT_FILE_AGENT_RUNTIME=opencode` bridge is set. The skill name is historical.

> For the OTHER agent type — the in-process `defineAgent` authored in `ai-agents.ts`
> (object-mode, embeddable via `<AiChat>`) — use **`om-create-ai-agent`** instead. This skill
> is only for the `agents/<id>/` file-defined path.

## The mental model (four building blocks)

| Block | File | What it is |
|---|---|---|
| **Instructions** | `AGENT.md` body | Who the agent is + how it behaves (plain prose) |
| **Outcome** | `OUTCOME.md` | The exact REQUIRED shape of the answer (JSON Schema) |
| **Tools** | `tools/*.ts` | Concrete read-only actions (data lookups) |
| **Skills** | `skills/<id>/SKILL.md` | Step-by-step playbooks loaded on demand |
| **Sub-agents** | `sub-agents/<id>/` | Narrow specialists the primary delegates to |

The agent **never writes domain data**: it returns a typed result (`research`, `proposal`, or `artifact`). A `proposal` carries `{ options[], rationale? }`, where each option lists `actions` and an optional `confidence` (0–1). A configurable disposition gate (the workflow's "Invoke Agent" node) either auto-approves above a confidence threshold (subject to the tenant switch, guardrails, trace completeness, and server-side action risk) or routes to a human in the Caseload. Missing confidence always routes to a human (fail-closed); an empty `options` array terminates as `none_proposed`.

## Hard gates — NEVER violate (the agent is rejected at load if you do)

1. **Propose-only.** A file agent may declare ONLY read-only tools. The loader
   (`lib/sdk/defineAgent.ts` C8 check) **rejects the agent at load** if it lists a tool that is
   `isMutation: true` **or unknown** (fail-closed). Never give it a write/mutation tool.
2. **Tool source.** A `// @ref <defineAiTool id>` tool may resolve to a tool built in a
   **package** (`packages/**`, compiled to dist) **or** in an **app module**
   (`apps/<app>/src/modules/**`). An app-module `defineAiTool` referenced via `@ref` MUST be
   **Node-safe** (no UI/browser or Next.js imports), **read-only** (`isMutation: false`), and
   declare explicit **`requiredFeatures`** (ACL-gated). The standalone MCP loader compiles and
   imports each module entry in isolation, so a broken app module is logged and skipped without
   dropping other tools (such as `submit_outcome`). For logic that does not need server or DB
   access, use a **local sandboxed tool** (`tools/*.ts` with `run(args)`, run in `isolated-vm`
   via `run_skill_script`) as an alternative. A **local** tool is NOT listed in `AGENT.md`
   `tools:` — it auto-registers under the synthetic `__agent_tools__` skill; listing it there
   makes the load gate reject it as an unknown tool. Only `@ref` tools belong in `tools:`.
   - **Web egress:** for public web access, list the built-in read-only tools
     `agent_orchestrator.web_search` / `agent_orchestrator.web_fetch` in `tools:` (example:
     `agent_examples/agents/deal_web_researcher`). They are ACL-gated behind the default-off
     `agent_orchestrator.web_search` and `agent_orchestrator.web_fetch` features and run
     server-side via `@open-mercato/web-research` (never the sandbox); the tenant must grant
     the required feature(s), and adapters are configured via `OM_WEB_SEARCH_ADAPTERS`
     (`model-native` default, or per-tenant settings at **Agents → Web search**). See
     `.ai/docs/agent-orchestrator/identity-and-web-egress.md` and spec
     `2026-07-11-agent-web-search-tool.md`.
3. **Sandbox.** Local `tools/*.ts` and `skills/**/scripts/*.ts` run in `isolated-vm`:
   **no `fs`, no net, no `require`, no `process`**, 30s / 32MB cap. They are pure functions of
   `args`. They cannot reach the web, the disk, or Google Drive — do not pretend they can.
4. **OUTCOME schema subset.** The JSON Schema in `OUTCOME.md` must stay in the subset compiled
   by `lib/sdk/outcomeSchema.ts`. **Forbidden keywords:** `oneOf`, `anyOf`, `allOf`, `$ref`,
   `format` (and similar) — they fail generation loudly. Mirror the supported shape used by the
   example (object/array/string/number/boolean, `const`, `enum`, `required`, `properties`,
   `items`, `additionalProperties:false`, `minItems`/`minLength`/`minimum`/`maximum`).
   Every `object` MUST list its `properties`: an object without them always validates to `{}`
   (content dropped; `yarn generate` warns). Optional properties are fine — on the native
   runtime the model gets a strict variant (all required, optional ones `nullable`) and the
   answer is mapped back and judged by your authored schema.
5. **Sub-agent depth = 1.** A sub-agent is research-only (`kind: research`, no proposal OUTCOME) and may not
   declare its own `subAgents`.
6. **Generated files.** Never hand-edit `generated/file-agents.generated.ts` or
   `docker/opencode/{agents,skills}/*` — they are `yarn generate` output.

## Preflight (confirm once with the user)

- Enterprise agents enabled in `apps/mercato/.env`:
  `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true`.
- An AI provider key is set (Anthropic or OpenAI). The skill itself does not need it to WRITE
  the files, but the agent cannot RUN without it.
- Only for an `artifact` agent (or with the deprecated `OM_AGENT_FILE_AGENT_RUNTIME=opencode`):
  the OpenCode container is available
  (`docker compose --project-directory . -f starters/docker/compose.infra.yml up -d opencode`).
  A `research` / `proposal` agent runs natively and needs no container.

## Step 1 — Define the agent with the user

Pin three things (one agent = one job):
1. **Decision** it proposes (e.g. "next pipeline stage for a deal").
2. **Inputs/data** it needs and **how it gets them** — inline in the run input, a read-only
   `@ref` tool (from a package or a qualifying app module), or a local sandboxed tool. There is no run-input schema file: the input
   is free-form JSON, so name the fields you expect in the AGENT.md body (and ship a `SAMPLE.json`).
3. **Outcome shape** (`resultKind`) — `research` (returns `data`), `proposal` (returns `{ options[], rationale? }` with ranked options, each carrying `id`, `label`, `actions`, and optional `confidence`/`rationale`), or `artifact` (produces files in `agent_run_artifacts`; fixed envelope with no JSON block in `OUTCOME.md`).

Then pick:
- **Where it lives.** `apps/mercato/src/modules/<module>/agents/<id>/` (app module — like the
  shipped `agent_examples`) OR `packages/<pkg>/src/modules/<module>/agents/<id>/` (package).
  An app-module `defineAiTool` referenced via `@ref` must be Node-safe, read-only
  (`isMutation: false`), and declare `requiredFeatures`; for logic without server/DB access, use
  a local sandboxed tool.
- **Agent id** (dotted, e.g. `deals.health_check_file`) and **folder name** (snake/underscore,
  e.g. `deals_health_check`).
- **Provider/model** (e.g. `anthropic` / `claude-sonnet-4-5` — use a model id your
  configured provider key can call) and `maxSteps`.

## Step 2 — Scaffold `agents/<folder>/AGENT.md`

Frontmatter (`id`, `label`, `description` are ALL required — `parseAgentMarkdown` returns
`null` and `yarn generate` silently omits the agent if any is missing; the rest are optional):

```markdown
---
id: <module>.<name>
label: <Human label>
description: <one line>
provider: anthropic            # or openai
model: claude-sonnet-4-5       # provider/model the agent runtime calls
skills: [<skill_id>]           # optional
subAgents: [<subagent_id>]     # optional
maxSteps: 12                   # optional
---
<Plain-prose instructions: who the agent is, what ONE decision it makes, how to reason,
and that it must express confidence 0–1 with an honest rationale. Tell it to call the
relevant read tool when given only an id instead of inline data, and that it can NEVER
modify anything — the only way to change state is the proposal it returns.>
```

> Write ONLY the agent's own instructions in the body. The generator auto-appends the
> `## Outcome contract` (from `OUTCOME.md`), a `## Sub-agents` fan-out section (when `subAgents`
> is set), and the terminal `submit_outcome` instruction — do NOT hand-write those, and never
> restate the outcome shape in the body (the rendered `## Outcome contract` is the source of truth).

## Step 3 — Scaffold `agents/<folder>/OUTCOME.md`

Frontmatter carries ONLY `kind`. The result schema is the **FIRST** fenced ` ```json ` block;
trailing prose is guidance for the model. Proposal example (copy this exact shape, adapt the
payload):

```markdown
---
kind: proposal
---
` ` `json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["options"],
  "properties": {
    "options": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "label", "actions", "confidence"],
        "properties": {
          "id": { "type": "string", "minLength": 1 },
          "label": { "type": "string", "minLength": 1 },
          "rationale": { "type": "string", "minLength": 1 },
          "confidence": { "type": "number", "minimum": 0, "maximum": 1 },
          "actions": {
            "type": "array", "minItems": 1,
            "items": {
              "type": "object", "additionalProperties": false,
              "required": ["type", "payload"],
              "properties": {
                "type": { "const": "<action_type>" },
                "payload": { "type": "object", "additionalProperties": false,
                  "required": ["<field>"],
                  "properties": { "<field>": { "type": "string", "minLength": 1 } } }
              }
            }
          }
        }
      }
    },
    "rationale": { "type": "string", "minLength": 1 }
  }
}
` ` `

<Guidance prose: the EXACT shape (`{ options[], rationale? }`), when to return `"options": []`
("nothing proposed"), common mistakes to avoid, and "pass this object as the `outcome` argument
of submit_outcome — an object, not a string.">
```

**No `maxItems` / `maxLength` in the subset.** You can set a minimum (`minItems`, `minLength`)
but cannot cap a length — so "**exactly one** action" is enforced in the guidance prose, not the
schema. Say it explicitly.

**One of N action types.** The subset has no `oneOf` / `anyOf`, so you cannot switch the
`payload` shape on `type`. Model it as `type: { "type": "string", "enum": [...] }` plus a single
`payload` object whose action-specific fields are all OPTIONAL, then pin which `payload` field
each `type` uses in the prose. (A single fixed action keeps `type: { "const": "<action_type>" }`.)

For a **research** agent use `kind: research` and let the schema BE the data object
itself at the top level — do NOT wrap it in a `data` key (the runtime wraps it as
`{ kind, data }` for you); there is no `options[]` envelope.

For an **artifact** agent use `kind: artifact` with **no** fenced `json` block — the
file-plane envelope (`{ artifacts[], summary? }`) is fixed and runs on the OpenCode runtime.

## Step 4 — Optional skills / sub-agents / tools

- **Skill:** `skills/<id>/SKILL.md`. The frontmatter `id` falls back to the dir name, but the
  value in the agent's `skills: [<id>]` MUST equal the resolved skill id — so if you give the
  skill a custom `id`, set it explicitly in the SKILL.md frontmatter, otherwise it silently
  detaches (load-time warn + skip). SKILL.md frontmatter carries `id`/`label`/`description`
  (+ optional `tools: []`). Optional `TEMPLATE.md`, `examples/*.md`, `scripts/*.ts`
  (sandboxed `run(args)`).
- **Sub-agent:** `sub-agents/<id>/AGENT.md` + `OUTCOME.md` — `kind: research` only, no `subAgents`.
  Same required AGENT.md frontmatter (`id`/`label`/`description`) as a primary; the parent's
  `subAgents: [<id>]` must equal the sub-agent's frontmatter `id`.
- **Tool:** `tools/<name>.ts` = either `// @ref <defineAiTool id>` (read-only, ACL-gated,
  listed in `AGENT.md` `tools:`; app-module tools must also be Node-safe) OR a sandboxed local tool exporting `run(args)` (a pure function
  of `args`; do NOT list it in `tools:` — see Hard gate 2). The agent invokes a local tool by
  calling the `run_skill_script` MCP tool (OpenCode id
  `open-mercato_agent_orchestrator_run_skill_script`) with
  `{ skillId: "__agent_tools__", scriptName: "<file basename, no .ts>", args: { … } }`. The local
  tool is a top-level `function run(args)` (export optional) that RETURNS a plain
  JSON-serializable object — synchronous, pure, no side effects.
- **Sample input (optional):** `agents/<folder>/SAMPLE.json` — pure JSON of one run input; powers
  the Playground "Insert sample" button.
- **Governance (optional):** `agents/<folder>/GOVERNANCE.json` — `{ "principal"?, "integrity"?,
  "untrustedInputs"?, "modelSettings"? }`, the same shapes `defineAgent` takes (integrity paths
  are relative to the result envelope, e.g. `data.findings[*].id`). `yarn generate` fails on an
  unknown key or bad JSON; the loader refuses to register an agent whose declaration does not
  validate, and an artifact (OpenCode) agent may not declare `untrustedInputs`, `modelSettings`,
  a principal in `intersect` mode (declared, or the `OM_AGENT_TOOL_ACL_MODE` default) or an
  `enforce: "prepare_step"` rule.

Keep `tsconfig.json` `exclude` covering `agents/**/scripts/**` + `agents/**/tools/**` so `tsc`
does not type-check loose sandbox sources (see `apps/mercato/tsconfig.json`).

## Step 5 — Generate + verify

```bash
yarn generate
```

> If `yarn generate` fails with `Error: CLI not built. Run "yarn build:packages" first.`
> (a fresh checkout / worktree where `packages/cli/dist/bin.js` is absent), run
> `yarn build:packages` once first, then re-run `yarn generate`. An already-set-up dev
> checkout does not need this.

Then verify, do not assume:
- The agent id appears in `packages/enterprise/src/modules/agent_orchestrator/generated/file-agents.generated.ts`.
- Container artifacts emitted under `docker/opencode/{agents,skills}/`.
- It passed the load gate (no `[internal] file agent "<id>" declares mutating/unknown tool …
  skipping registration` warning).
- Only when it runs on OpenCode (`artifact` agent or the deprecated bridge): restart OpenCode to pick it up: `docker compose --project-directory . -f starters/docker/compose.infra.yml up -d opencode` (hot-reload is not guaranteed). A native agent is loaded from the regenerated manifest and needs no container restart.

Targeted checks:
```bash
yarn workspace @open-mercato/cli test --testPathPatterns agent-files
yarn typecheck --filter=@open-mercato/enterprise --filter=@open-mercato/cli
mercato ai_assistant mcp:list-tools   # expect the FULL tool set, not just 3 Code Mode tools
```

## Step 6 — Run it + the approval gate (tell the user)

1. Backend → Agent Orchestrator → **Playground**: pick the agent, paste sample input, Run.
2. An `proposal` result becomes an `AgentProposal`. The disposition gate decides:
   - "always ask" / low confidence → it waits in the **Caseload** for approve/edit/reject;
   - confidence ≥ the node's auto-approve threshold → auto-approved + effected, logged to audit.
3. Auto-approve is **off by default** — it is set per "Invoke Agent" workflow node, a deliberate
   decision the operator makes.

## Acceptance — self-test the skill ~2×

Run the full flow twice with two DIFFERENT shapes (e.g. one `proposal` with a sub-agent + a
read tool, one `research` with no tools):
- files written under `agents/<id>/`,
- `yarn generate` clean, agent in the manifest, no load-gate warning,
- a dry-run in the Playground returns a schema-valid outcome.
If the load gate skips the agent, re-read Hard gates 1–2 (mutation/unknown tool, or an app-module tool that failed to compile/import).

## Reference (authoritative, do not template from memory)

- Convention + gates: `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`.
- Working examples to copy: `apps/mercato/src/modules/agent_examples/agents/deals_health_check/`
  (`AGENT.md`, `OUTCOME.md`, `skills/stage_playbook/`, `sub-agents/activity_scan/`) and
  `agents/support_resolution_advisor/` (local sandboxed `tools/lookup_ticket_history.ts`).
- Parsers/loader/generator: `lib/sdk/{agentMarkdown,outcomeSchema,skillMarkdown,defineFileAgent}.ts`,
  `lib/sdk/defineAgent.ts` (load gate), `packages/cli/src/lib/generators/extensions/agent-files.ts`.
- Business-audience guide (the why, for non-technical stakeholders): the "Agent AI w Open Mercato"
  doc this skill was built from.
