/**
 * Pure mapping from a failed playground run response to the error surface the
 * page renders. A `code: 'guardrail_blocked'` body (data-honesty spec §3.6) is
 * a policy verdict with a typed reason and gets its own alert; anything else
 * degrades to the generic run-failed message. Kept pure so the contract seam
 * is unit-testable without React (same pattern as `playgroundToolCalls.ts`).
 *
 * The route answers in English — `error` is an API contract string a third
 * party integrates against, not UI copy — so the page must never render it
 * verbatim. `messageKey` is what it renders instead: the run route stamps a
 * stable `code` on every failure it classifies, and each code has a locale
 * entry. `message` survives only as the last-resort text for a body carrying a
 * code this build does not know, which is the honest reading of "something the
 * server named and we cannot".
 */

export type RunErrorState =
  | { kind: 'guardrail'; guardrailKind: string; phase: string }
  | { kind: 'generic'; messageKey: string | null; message: string | null; detail?: string }

/**
 * Every `code` the agent-run route classifies, mapped to its locale entry.
 *
 * The keys are the module's existing `agent_orchestrator.errors.*` block —
 * translated one-for-one against the route's English strings, and until now
 * referenced by nothing. A code missing here falls back to the route's English
 * `error` text, so adding a classified failure to the route means adding a row
 * here and an `errors.*` entry in all five locales.
 */
const RUN_ERROR_MESSAGE_KEYS: Readonly<Record<string, string>> = {
  agent_not_found: 'agent_orchestrator.errors.agent_not_found',
  agent_invoke_denied: 'agent_orchestrator.errors.agent_invoke_denied',
  agent_principal_missing: 'agent_orchestrator.errors.agent_principal_missing',
  agent_output_invalid: 'agent_orchestrator.errors.agent_invalid_output',
  agent_run_timeout: 'agent_orchestrator.errors.timeout',
  agent_capacity_exhausted: 'agent_orchestrator.errors.capacity',
  no_provider_configured: 'agent_orchestrator.errors.no_provider_configured',
  api_key_missing: 'agent_orchestrator.errors.api_key_missing',
  provider_rejected: 'agent_orchestrator.errors.provider_rejected',
  agent_run_failed: 'agent_orchestrator.errors.agent_run_failed',
  agent_run_cancelled: 'agent_orchestrator.errors.agent_run_cancelled',
  agent_definition_stale_reference: 'agent_orchestrator.errors.agent_definition_stale_reference',
  outcome_schema_rejected: 'agent_orchestrator.errors.outcome_schema_rejected',
  provider_model_unavailable: 'agent_orchestrator.errors.provider_model_unavailable',
  agent_call_settings_unsupported: 'agent_orchestrator.errors.call_settings_unsupported',
  agent_runtime_unsupported: 'agent_orchestrator.errors.runtime_unsupported',
  agent_attachment_envelope_invalid: 'agent_orchestrator.errors.attachments.envelope_invalid',
  agent_attachment_not_accepted: 'agent_orchestrator.errors.attachments.not_accepted',
  agent_attachment_limit_exceeded: 'agent_orchestrator.errors.attachments.limit_exceeded',
  agent_attachment_access_denied: 'agent_orchestrator.errors.attachments.access_denied',
  agent_attachment_not_found: 'agent_orchestrator.errors.attachments.not_found',
  agent_attachment_unsupported_type: 'agent_orchestrator.errors.attachments.unsupported_type',
  agent_attachment_empty_content: 'agent_orchestrator.errors.attachments.empty_content',
  agent_attachment_model_unsupported: 'agent_orchestrator.errors.attachments.model_unsupported',
  agent_attachment_unreadable: 'agent_orchestrator.errors.attachments.unreadable',
  agent_attachment_bounded_read_unsupported: 'agent_orchestrator.errors.attachments.bounded_read_unsupported',
  agent_attachment_service_unavailable: 'agent_orchestrator.errors.attachments.service_unavailable',
  agent_attachment_access_timeout: 'agent_orchestrator.errors.attachments.access_timeout',
}

export function runErrorMessageKeyForCode(code: unknown): string | null {
  if (typeof code !== 'string') return null
  return RUN_ERROR_MESSAGE_KEYS[code] ?? null
}

export function runErrorStateFromBody(body: unknown): RunErrorState {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>
    if (record.code === 'guardrail_blocked') {
      return {
        kind: 'guardrail',
        guardrailKind: typeof record.kind === 'string' && record.kind ? record.kind : 'unknown',
        phase: typeof record.phase === 'string' && record.phase ? record.phase : 'unknown',
      }
    }
    const detail = typeof record.reason === 'string' && record.reason.trim() ? { detail: record.reason } : {}
    const messageKey = runErrorMessageKeyForCode(record.code)
    if (messageKey) return { kind: 'generic', messageKey, message: null, ...detail }
    if (typeof record.error === 'string' && record.error.trim()) {
      return { kind: 'generic', messageKey: null, message: record.error, ...detail }
    }
  }
  return { kind: 'generic', messageKey: null, message: null }
}
