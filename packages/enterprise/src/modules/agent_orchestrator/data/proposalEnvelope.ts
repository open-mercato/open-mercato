import {
  PROPOSAL_OPTIONS_MAX,
  PROPOSAL_OPTION_ID_MAX,
  PROPOSAL_OPTION_LABEL_MAX,
  PROPOSAL_RATIONALE_MAX,
  agentProposalSchema,
  proposedActionSchema,
  type AgentProposalPayload,
  type ProposalOption,
  type ProposedAction,
} from './validators'

/**
 * Pure helpers over the proposal envelope (`{ options[], rationale? }`).
 *
 * Server-safe and dependency-free like `agentIcons.ts`/`agentTags.ts`, so the runner,
 * the dispose command and the Caseload all read one implementation. Every function tolerates an arbitrary `unknown` payload: a stored
 * row, an agent's declared OUTCOME object and an operator's edited payload all arrive
 * here unvalidated.
 */

/** Id prefix + label an option gets when the agent omits its own. */
export const IMPLICIT_OPTION_ID = 'primary'
export const IMPLICIT_OPTION_LABEL = 'Proposal'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function clampConfidence(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

function readActions(value: unknown): ProposedAction[] {
  if (!Array.isArray(value)) return []
  const actions: ProposedAction[] = []
  for (const entry of value) {
    const parsed = proposedActionSchema.safeParse(entry)
    if (parsed.success) actions.push(parsed.data)
  }
  return actions
}

function buildOption(raw: unknown, index: number, fallbackLabel: string): ProposalOption | null {
  if (!isRecord(raw)) return null
  const actions = readActions(raw.actions)
  if (actions.length === 0) return null
  const id = clampText(raw.id, PROPOSAL_OPTION_ID_MAX) ?? `${IMPLICIT_OPTION_ID}_${index + 1}`
  const label = clampText(raw.label, PROPOSAL_OPTION_LABEL_MAX) ?? fallbackLabel
  const rationale = clampText(raw.rationale, PROPOSAL_RATIONALE_MAX)
  const confidence = clampConfidence(raw.confidence)
  return {
    id,
    label,
    actions,
    ...(rationale !== undefined ? { rationale } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  }
}

/**
 * What a persisted payload actually is, before anything tries to read options
 * out of it.
 *
 * `absent` and `unreadable` are deliberately NOT the same answer. An empty
 * option set is a real agent verdict ("I looked and had nothing to offer");
 * a payload that cannot be read is a FAULT, and rendering it as the former
 * tells an operator the agent proposed nothing when it may have proposed
 * something substantial. That mistake is invisible and unrecoverable — the
 * operator rejects a decision they were never shown.
 */
export type ProposalPayloadSource =
  | { kind: 'record'; record: Record<string, unknown> }
  | { kind: 'absent' }
  | { kind: 'unreadable' }

/**
 * Resolve a persisted payload to its object form.
 *
 * `agent_proposals.payload` is a **jsonb** column that is encrypted at rest, and
 * the decryptor hands back a JSON *string*: `decryptFields` never parses a
 * decrypted value (`tenantDataEncryptionService.ts` — auto-parsing crashed React
 * renders for text columns whose value happened to be valid JSON, issue #1810).
 * That rule is right for typed text columns and wrong for a jsonb envelope, so
 * the string becomes an object again here, at the one boundary that knows this
 * payload is JSON.
 */
export function proposalPayloadSource(raw: unknown): ProposalPayloadSource {
  if (raw === null || raw === undefined) return { kind: 'absent' }
  if (isRecord(raw)) return { kind: 'record', record: raw }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return { kind: 'absent' }
    try {
      const parsed = JSON.parse(trimmed)
      if (isRecord(parsed)) return { kind: 'record', record: parsed }
    } catch {
      // Falls through: a non-JSON string is ciphertext that never decrypted, or
      // a shape this module does not own. Either way it is not readable.
    }
  }
  return { kind: 'unreadable' }
}

/** True when a payload is present but could not be read — never when it is legitimately empty. */
export function isProposalPayloadUnreadable(raw: unknown): boolean {
  return proposalPayloadSource(raw).kind === 'unreadable'
}

/** True when a payload is an object carrying an `options` array — the only proposal shape. */
export function hasProposalOptions(raw: unknown): boolean {
  const source = proposalPayloadSource(raw)
  return source.kind === 'record' && Array.isArray(source.record.options)
}

type NormalizedOptionPair = {
  normalized: ProposalOption
  raw: Record<string, unknown>
}

function buildSuffixedOptionId(baseId: string, suffix: number): string {
  const tag = `_${suffix}`
  const maxBaseLength = Math.max(0, PROPOSAL_OPTION_ID_MAX - tag.length)
  return `${baseId.slice(0, maxBaseLength)}${tag}`
}

/**
 * Option ids are the disposition's addressing scheme, so two options may not share
 * one — a duplicate would make `selectedOptionId` ambiguous and silently run the
 * wrong plan. Later duplicates are suffixed rather than dropped, trimming the base
 * id first so the numeric suffix fits inside `PROPOSAL_OPTION_ID_MAX`.
 */
function dedupeOptionIds(options: ProposalOption[]): ProposalOption[] {
  const seen = new Set<string>()
  return options.map((option) => {
    const baseId = option.id.slice(0, PROPOSAL_OPTION_ID_MAX)
    if (!seen.has(baseId)) {
      seen.add(baseId)
      return baseId === option.id ? option : { ...option, id: baseId }
    }
    let suffix = 2
    let candidate = buildSuffixedOptionId(baseId, suffix)
    while (seen.has(candidate)) {
      suffix += 1
      candidate = buildSuffixedOptionId(baseId, suffix)
    }
    seen.add(candidate)
    return { ...option, id: candidate }
  })
}

function extractNormalizedOptions(
  record: Record<string, unknown>,
  fallbackLabel?: string,
): NormalizedOptionPair[] {
  if (!Array.isArray(record.options)) return []
  const label = clampText(fallbackLabel, PROPOSAL_OPTION_LABEL_MAX) ?? IMPLICIT_OPTION_LABEL
  const pairs: NormalizedOptionPair[] = []
  const slice = record.options.slice(0, PROPOSAL_OPTIONS_MAX)
  for (let index = 0; index < slice.length; index += 1) {
    const entry = slice[index]
    const normalized = buildOption(entry, index, label)
    if (normalized && isRecord(entry)) {
      pairs.push({ normalized, raw: entry })
    }
  }
  const deduped = dedupeOptionIds(pairs.map((pair) => pair.normalized))
  return pairs.map((pair, idx) => ({
    normalized: deduped[idx],
    raw: pair.raw,
  }))
}

/**
 * Coerce a proposal payload into the canonical envelope. A payload without an
 * `options` array has no options.
 *
 * Bounds are applied by clamping rather than rejection: a model that returns an
 * over-long rationale or an eleventh option must not lose its whole proposal to a
 * validation error the operator can do nothing about.
 */
export function normalizeProposalEnvelope(raw: unknown, fallbackLabel?: string): AgentProposalPayload {
  const source = proposalPayloadSource(raw)
  if (source.kind !== 'record') return { options: [] }
  const record = source.record
  const rationale = clampText(record.rationale, PROPOSAL_RATIONALE_MAX)
  const withRationale = (options: ProposalOption[]): AgentProposalPayload => ({
    options,
    ...(rationale !== undefined ? { rationale } : {}),
  })

  if (Array.isArray(record.options)) {
    return withRationale(extractNormalizedOptions(record, fallbackLabel).map((pair) => pair.normalized))
  }

  return withRationale([])
}

/**
 * Narrow a proposal payload to the single option chosen by human or automatic
 * disposition before handing it to a workflow.
 *
 * Copies the raw top-level record and replaces only `options` with the chosen
 * option (merging raw option extras under the normalized id/actions/fields), so
 * custom-agent top-level fields survive while `options.0` always addresses the
 * approved/edited option and unchosen options cannot run. Uses the same option
 * indexing and deduplication as `normalizeProposalEnvelope` so model-omitted ids
 * (e.g. `primary_2`) match reliably. Fails closed (`options: []`) when a non-empty
 * `selectedOptionId` does not match any option. Leaves `raw` untouched when
 * `selectedOptionId` is absent (e.g. `rejected` or `none_proposed`).
 */
export function selectProposalPayloadOption(
  raw: unknown,
  selectedOptionId?: string | null,
  fallbackLabel?: string,
): unknown {
  if (!selectedOptionId) return raw
  const source = proposalPayloadSource(raw)
  if (source.kind !== 'record') return raw
  const record = source.record
  if (!Array.isArray(record.options)) return record

  const match = extractNormalizedOptions(record, fallbackLabel).find(
    (pair) => pair.normalized.id === selectedOptionId,
  )
  if (!match) {
    return { ...record, options: [] }
  }
  const {
    id: _rawId,
    label: _rawLabel,
    actions: _rawActions,
    rationale: _rawRationale,
    confidence: _rawConfidence,
    ...rawExtras
  } = match.raw
  return {
    ...record,
    options: [{ ...rawExtras, ...match.normalized }],
  }
}

/** Highest confidence first; an option that declared none ranks as 0. Stable for ties. */
export function rankProposalOptions(options: readonly ProposalOption[]): ProposalOption[] {
  return [...options].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))
}

/** The option a reviewer sees first, and the one auto-approval considers. */
export function leadProposalOption(payload: unknown): ProposalOption | null {
  const { options } = normalizeProposalEnvelope(payload)
  return rankProposalOptions(options)[0] ?? null
}

export function findProposalOption(payload: unknown, optionId: string): ProposalOption | null {
  const { options } = normalizeProposalEnvelope(payload)
  return options.find((option) => option.id === optionId) ?? null
}

export function listProposalOptionIds(payload: unknown): string[] {
  return normalizeProposalEnvelope(payload).options.map((option) => option.id)
}

/**
 * The value written to `agent_proposals.confidence` / `agent_runs.confidence`.
 *
 * Derived for display, still persisted for query: the traces `low-confidence` facet
 * filters on the indexed float column and a jsonb scan cannot replace it. The leader
 * option's confidence before disposition, the CHOSEN option's after.
 */
export function deriveEnvelopeConfidence(payload: unknown, selectedOptionId?: string | null): number | null {
  const option = selectedOptionId ? findProposalOption(payload, selectedOptionId) : leadProposalOption(payload)
  return option && typeof option.confidence === 'number' ? option.confidence : null
}

/** The plan that runs for the chosen option — or, absent a choice, the leader's. */
export function readProposalActions(payload: unknown, selectedOptionId?: string | null): ProposedAction[] {
  const option = selectedOptionId ? findProposalOption(payload, selectedOptionId) : leadProposalOption(payload)
  return option ? option.actions : []
}

/**
 * Replace one option's plan, leaving every other option, the option's own rationale
 * and confidence, and the envelope rationale untouched. Backs the operator's
 * structured edit: an override is a training signal only while the rest of the
 * agent's testimony survives it.
 */
export function replaceOptionActions(
  payload: unknown,
  actions: ProposedAction[],
  selectedOptionId?: string | null,
): AgentProposalPayload {
  const envelope = normalizeProposalEnvelope(payload)
  const targetId = selectedOptionId ?? rankProposalOptions(envelope.options)[0]?.id
  if (!targetId || actions.length === 0) return envelope
  return {
    ...envelope,
    options: envelope.options.map((option) => (option.id === targetId ? { ...option, actions } : option)),
  }
}

/** True when the payload validates as the canonical envelope with no coercion applied. */
export function isProposalEnvelope(payload: unknown): payload is AgentProposalPayload {
  return agentProposalSchema.safeParse(payload).success
}
