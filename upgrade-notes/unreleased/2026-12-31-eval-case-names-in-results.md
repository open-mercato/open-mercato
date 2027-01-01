---
pr: 15145
---

## Agent Orchestrator: evaluation results name their case (#15145)

No database migration, no new permission.

- Evaluation results, the run dialog's case set, the run page, the comparison and the case page now show the case name with a short id (or the case key for eval-set files). A case without a name reads "Unnamed case", a case whose record is gone "Deleted case".
- `GET /api/agent_orchestrator/eval-runs/:id` adds `eval_case_key` (eval-set file runs only) and `eval_case_deleted` to every case run. **Behaviour change:** `eval_case_name` is now the name frozen when the run started, so renaming a case no longer changes finished runs. Runs without a frozen eval set still use the current name.
- `GET /api/agent_orchestrator/eval-runs/compare` adds `deleted` to every case, and `GET /api/agent_orchestrator/eval-cases` adds `process_type` to every item.

## `.env.example`: default OpenAI model is `gpt-5.4-mini` (#15145)

OpenAI has deprecated `gpt-5-mini`, the previous example value of `OM_AI_MODEL`, and rejects calls to it. New apps start with `gpt-5.4-mini`.

**Action:** existing apps keep their own `.env`. If it still has `OM_AI_MODEL=gpt-5-mini`, change it to a supported model such as `gpt-5.4-mini`, and check any `OM_AI_AVAILABLE_MODELS_OPENAI` allowlist.
