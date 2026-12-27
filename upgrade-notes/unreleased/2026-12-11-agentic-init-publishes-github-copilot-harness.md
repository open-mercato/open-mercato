---
pr: 11751
---

## `mercato agentic:init` publishes the GitHub Copilot harness (#11751)

`yarn mercato agentic:init` generated the GitHub Copilot files (`.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`, `.vscode/mcp.json.example`) into its staging copy but left them out of the ownership manifest, so they were never copied into the app, although the summary listed them. A bare `--update-harness` also treated Copilot as selected in every app whose `tiers.json` lists ignored agents, because Copilot is never written to `agents.ignore`.

Copilot files are now published and recorded in `.ai/harness/manifest.json` (also by `create-mercato-app`). A bare `--update-harness` keeps Copilot only when the app already has `.github/instructions/entity-guard.instructions.md`; a team-owned `.github/copilot-instructions.md` on its own no longer counts. Switching Copilot off with `--update-harness --tool <other tools>` also holds when that guard file stays in the app because of local edits: the manifest records it under `deselectedTools`. Name `github-copilot` in `--tool` to switch Copilot back on. Apps that chose Copilot through `agentic:init` and never received the files can run `yarn mercato agentic:init --update-harness --tool <tools>,github-copilot` once. Existing Copilot files that differ from the generated ones are kept, with the new version written next to them as `.incoming`.
