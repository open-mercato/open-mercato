import { z } from 'zod'
import { AgentAttachmentError } from './errors'

/**
 * Reserved runtime input envelope for passing platform attachments INTO a native
 * agent run. Carried on a reserved `__files` key OUTSIDE the agent's business
 * `input` schema, so the agent's typed contract stays clean. Inputs are opaque
 * attachment UUIDs only (never inline bytes or raw storage keys), so the
 * attachments module's storage routing, RBAC, and owner policies always apply.
 */
export const agentFileInputItemSchema = z
  .object({
    attachmentId: z.string().uuid(),
    /** Optional display-name override (sanitized basename; never used to infer MIME). */
    as: z.string().max(255).optional(),
    /** Reserved legacy flag; `ocrText: true` is rejected on native with `agent_attachment_envelope_invalid`. */
    ocrText: z.boolean().optional(),
  })
  .strict()

export const agentFileInputSchema = z
  .object({
    attachments: z.array(agentFileInputItemSchema).max(20),
  })
  .strict()

export type AgentFileInput = z.infer<typeof agentFileInputSchema>

/** Reserved envelope key on a run's input: `input.__files?: AgentFileInput`. */
export const FILE_INPUT_ENVELOPE_KEY = '__files' as const

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g

/**
 * Sanitizes an attachment display name (`as` or `fileName`): strips directory
 * segments, removes ASCII control characters, trims whitespace, and caps length
 * at 255 chars. Returns `null` when nothing usable remains.
 */
export function sanitizeAttachmentDisplayName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.replace(/\\/g, '/')
  const lastSlash = normalized.lastIndexOf('/')
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
  const cleaned = base.replace(CONTROL_CHARS_RE, '').trim().slice(0, 255)
  return cleaned.length > 0 ? cleaned : null
}

/**
 * Lenient split kept for non-strict internal callers; prefer
 * {@link parseFileInputStrict} on all runtime invocation paths.
 */
export function extractFileInput(input: unknown): { input: unknown; files: AgentFileInput | null } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { input, files: null }
  const record = input as Record<string, unknown>
  if (!(FILE_INPUT_ENVELOPE_KEY in record)) return { input, files: null }
  const { [FILE_INPUT_ENVELOPE_KEY]: rawEnvelope, ...business } = record
  const parsed = agentFileInputSchema.safeParse(rawEnvelope)
  return { input: business, files: parsed.success ? parsed.data : null }
}

/**
 * Strictly parses the reserved `__files` envelope from a run's raw input.
 *
 * - Absent `__files` → `{ input: rawInput, files: null }`.
 * - Empty `{ attachments: [] }` → `{ input: business, files: { attachments: [] } }`.
 * - Malformed shape, unknown keys, non-UUIDs, >20 items, duplicate
 *   `attachmentId`s, or `ocrText: true` → throws `AgentAttachmentError`
 *   (`422 agent_attachment_envelope_invalid`).
 */
export function parseFileInputStrict(rawInput: unknown): { input: unknown; files: AgentFileInput | null } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { input: rawInput, files: null }
  }
  const record = rawInput as Record<string, unknown>
  if (!(FILE_INPUT_ENVELOPE_KEY in record)) {
    return { input: rawInput, files: null }
  }
  const { [FILE_INPUT_ENVELOPE_KEY]: rawEnvelope, ...business } = record
  const parsed = agentFileInputSchema.safeParse(rawEnvelope)
  if (!parsed.success) {
    throw new AgentAttachmentError('agent_attachment_envelope_invalid', 'Malformed __files input envelope')
  }
  const seenIds = new Set<string>()
  for (const item of parsed.data.attachments) {
    if (item.ocrText === true) {
      throw new AgentAttachmentError(
        'agent_attachment_envelope_invalid',
        'ocrText: true is not supported on native attachment inputs',
        { attachmentId: item.attachmentId },
      )
    }
    const normalizedId = item.attachmentId.toLowerCase()
    if (seenIds.has(normalizedId)) {
      throw new AgentAttachmentError(
        'agent_attachment_envelope_invalid',
        'Duplicate attachmentId in __files envelope',
        { attachmentId: item.attachmentId },
      )
    }
    seenIds.add(normalizedId)
  }
  return { input: business, files: parsed.data }
}

export type ReconstructAttachmentRef = {
  attachmentId: string
  as?: string | null
}

/**
 * Reconstructs a run input carrying the canonical `__files` envelope from
 * decrypted `AgentRun.inputAttachments` provenance. Returns `businessInput`
 * unchanged when `inputAttachments` is null or empty.
 */
export function reconstructRunInputWithFiles(
  businessInput: unknown,
  inputAttachments: readonly ReconstructAttachmentRef[] | null | undefined,
): unknown {
  if (!inputAttachments || inputAttachments.length === 0) return businessInput
  const files: AgentFileInput = {
    attachments: inputAttachments.map(({ attachmentId, as }) => {
      const cleanAs = sanitizeAttachmentDisplayName(as)
      return cleanAs ? { attachmentId, as: cleanAs } : { attachmentId }
    }),
  }
  if (businessInput && typeof businessInput === 'object' && !Array.isArray(businessInput)) {
    return {
      ...(businessInput as Record<string, unknown>),
      [FILE_INPUT_ENVELOPE_KEY]: files,
    }
  }
  if (businessInput === null || businessInput === undefined) {
    return { [FILE_INPUT_ENVELOPE_KEY]: files }
  }
  return {
    value: businessInput,
    [FILE_INPUT_ENVELOPE_KEY]: files,
  }
}
