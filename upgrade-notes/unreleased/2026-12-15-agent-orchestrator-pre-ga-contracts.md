---
pr: 12661
---

## Migrate pre-GA Agent Orchestrator integrations (#12661)

No database migration runs. Existing records are unchanged. These steps apply to installations using Enterprise Agent Orchestrator.

### Before deploying

1. Review stored eval assertions in each tenant and organization, especially gates. Use the eval assertions API to change the **scorer key** `min_confidence` to `confidence_threshold`. Preserve the assertion's own key, severity and intended threshold. An assertion named `min_confidence` that already uses `confidence_threshold` needs no rename.
2. Supply `scorerKey` explicitly in assertion writes and eval files. Move any selector out of `config.scorer`. Validate existing configurations against the scorer schema. Confidence thresholds must be fractions between 0 and 1 and directions must be `gte` or `lte`. Confirm the intended value before correcting percentages.
3. Test in staging with a result that should fail each gate. Check that the gate records a failure. Unknown scorers and invalid configurations are skipped and can leave the remaining gates passing.
4. Resolve pending flat proposals before upgrading. Update agent outputs, file-agent OUTCOME schemas and workflow fixtures to put actions and confidence inside options. For example, return `{"options":[{"id":"primary","label":"Update","actions":[{"type":"set_stage","payload":{"stage":"qualified"}}],"confidence":0.9}]}`. Flat proposals now fail at runtime. Edited payloads must retain the selected option ID. Regenerate file agents after changing their definitions.

### Update integrations

- Use runtime `native` in place of `in-process` and `allowRuntimeOverride` in Agent Orchestrator's `defineAgent`. Import runtime errors from `lib/runtime/errors` and `DEFAULT_CONTEXT_TOKEN_BUDGET` from `lib/runtime/nativeAgentRunner`.
- Replace `lib/eval/scorers` imports with `lib/eval/registry` helpers such as `getScorerDefinition` and `runScorer`. Use `configSchema` for reads and writes and call `parseScorerConfig(scorerKey, config)` without a mode.
- Write span attributes `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` and `gen_ai.response.finish_reasons` (an array). Historical spans containing only bare token counts or finish reasons lose those values in the reader. Handle metadata sources `gen_ai`, `usage` and `none`. For trace ingestion use `offloadArtifactResult` with `createArtifactResultOffloader` and `ArtifactResultOffloader` in place of the key-only offloader.
- In run comparisons read each side's `content.request` and `content.response` statuses. Read system prompt, messages and tools from `diff.request` when available. Drop the per-agent metrics `capped` flag. Incomplete rollups trigger live computation. Artifact file links no longer need `?download=1`.
