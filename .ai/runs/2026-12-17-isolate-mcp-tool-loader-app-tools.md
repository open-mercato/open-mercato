# Execution Plan: Isolate MCP tool loader and allow app-module `defineAiTool` for file agents

## Goal

Isolate per-module compilation and import failures in the standalone bundled generated-registry loader so one broken app-local `ai-tools.ts` never drops the rest of the MCP tool registry, and lift the `agent_orchestrator` ban on referencing qualifying `apps/<app>/src/modules/**` `defineAiTool` entries from file-defined agents.

## Scope

- `packages/ai-assistant/src/modules/ai_assistant/lib/generated-registry-loader.ts`
- `packages/ai-assistant/src/modules/ai_assistant/lib/tool-loader.ts`
- `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`
- `packages/enterprise/src/modules/agent_orchestrator/.ai/skills/om-create-opencode-agent/SKILL.md`
- `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/generated-registry-loader.test.ts`
- `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/tool-loader.test.ts`
- `packages/enterprise/src/modules/agent_orchestrator/__tests__/propose-only-gate-app-tools.test.ts`

### Non-goals

- Do not change the generated format or contract of `ai-tools.generated.ts` (`BACKWARD_COMPATIBILITY.md`).
- Do not rewrite the `agent_examples` demo agents into file-defined agents.
- Do not alter the Next.js bundler import path (`@/.mercato/generated/ai-tools.generated`) or the non-bundled transpile path (`bundleLocalModules: false` / Jest CJS path).

## Implementation Plan

### Phase 1: Isolate per-module loading in the MCP registry loader

1.1 In `generated-registry-loader.ts`, when `bundleLocalModules: true`, parse top-level `import * as <ident> from "<spec>"` statements. Bundle each local specifier (`./`, `../`, `@/`) independently with `esbuild.build` (using `createAppAliasPlugin(appRoot)`, `packages: 'external'`), caching content-hashed `.mjs` artifacts under `.mercato/generated/app-modules/`. Catch compile/resolve errors per entry, log via `logger.error` + `getTelemetryRuntime()?.reportError`, and emit `const <ident> = {}`. Rewrite remaining namespace imports (local artifacts and bare package specifiers) to top-level `try { <ident> = await import(...); } catch (err) { ... }` guarded by a `Symbol.for`-keyed error handler so runtime import errors (e.g., Node-incompatible imports or top-level throws) are logged and isolated per module. Keep content-hashed wrapper caching so unchanged registries return the same ESM module object, and leave non-namespace fixtures on the existing `esbuild.build` path.

1.2 In `tool-loader.ts`, wrap per-module registration in `registerGeneratedAiToolEntries` with `try/catch` (logging + reporting errors and continuing) and update comments to reflect per-module isolation while preserving `aiToolConfigEntries` and `aiToolOverrideEntries` handling.

### Phase 2: Update Agent Orchestrator guidelines

2.1 Update `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md` (`Never` section) to replace the blanket ban on app-module `defineAiTool` references in file-agent `tools:` with the requirement that such tools be Node-safe (no UI/Next.js imports), read-only (`isMutation: false`), and declare `requiredFeatures`.

2.2 Update `packages/enterprise/src/modules/agent_orchestrator/.ai/skills/om-create-opencode-agent/SKILL.md` (`2. Tool source` and matching references) to allow `// @ref <defineAiTool id>` to app-module tools meeting those constraints, while keeping local sandboxed tools (`tools/*.ts` in `isolated-vm`) as the alternative for pure logic without server/DB access.

### Phase 3: Regression tests and verification

3.1 Add regression tests covering:
- compile-time failure in one `apps/*/ai-tools.ts` (syntax error / missing local import) does not block valid `apps/` and `packages/` tools and logs the error,
- runtime import failure in one `apps/*/ai-tools.ts` (missing package / top-level throw) does not block valid `apps/` and `packages/` tools and logs the error,
- `aiToolConfigEntries` and `aiToolOverrideEntries` preservation,
- content-hashed bundle caching (identical module instance on unchanged reloads) and reload on edits/recovery,
- loading `apps/mercato/src/modules/agent_examples/ai-tools.ts` and registering its tools in `toolRegistry` with `isMutation: false`,
- C8 propose-only gate in `defineAgent.ts` accepting a file agent referencing the read-only `agent_examples.get_support_policy` tool.

## Risks

- Content-hashed artifacts under `.mercato/generated/app-modules/` accumulate across edits (same trade-off as existing `.bundled-<digest>.mjs`); mitigated by keeping them under `.mercato/generated/` (gitignored).
- A broken app-module tool is skipped at runtime with an error log rather than crashing startup; any file agent referencing it will still fail closed at the C8 gate (`unknown` tool).

## Progress

PR: #12973

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Isolate per-module loading in the MCP registry loader

- [x] 1.1 Isolate per-entry compilation and import in `generated-registry-loader.ts` — 71e74ae822c
- [x] 1.2 Add per-entry error isolation in `tool-loader.ts` — 71e74ae822c (telemetry context & guard fix — 60091d7f153)

### Phase 2: Update Agent Orchestrator guidelines

- [x] 2.1 Update `AGENTS.md` rule for app-module `defineAiTool` — 5f2b519b813
- [x] 2.2 Update `om-create-opencode-agent` skill `SKILL.md` — 5f2b519b813

### Phase 3: Regression tests and verification

- [x] 3.1 Add regression tests for isolation, caching, registration, and C8 gate — 9ac39065810
