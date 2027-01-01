import { createHash } from 'node:crypto'
import { sanitizeAttachmentDisplayName } from '../runtime/fileInput'
import { canonicalJson } from './canonicalJson'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Normalizes top-level `__files` envelopes ONLY (never nested objects such as
 * `EvalSetManifest.cases[].input`, so `hashManifest` stays byte-identical):
 * - Strips empty `{ attachments: [] }` envelopes so attachment-free inputs hash identically.
 * - Strips `ocrText: false` and empty/null `as`.
 * - Sanitizes `as` via `sanitizeAttachmentDisplayName` so equivalent basenames match.
 */
function normalizeTopLevelInput(input: unknown): unknown {
  if (!isPlainRecord(input) || !Object.prototype.hasOwnProperty.call(input, '__files')) {
    return input
  }
  const rawFiles = input.__files
  if (!isPlainRecord(rawFiles) || !Array.isArray(rawFiles.attachments)) {
    return input
  }

  const otherFilesKeys = Object.keys(rawFiles).filter((key) => key !== 'attachments')
  if (rawFiles.attachments.length === 0 && otherFilesKeys.length === 0) {
    const { __files: _dropped, ...rest } = input
    return rest
  }

  const normalizedAttachments = rawFiles.attachments.map((entry) => {
    if (!isPlainRecord(entry)) return entry
    const normalized: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(entry)) {
      if (key === 'ocrText' && value === false) continue
      if (key === 'as') {
        if (typeof value === 'string') {
          const sanitized = sanitizeAttachmentDisplayName(value)
          if (sanitized && sanitized.length > 0) normalized.as = sanitized
        }
        continue
      }
      normalized[key] = value
    }
    return normalized
  })

  return {
    ...input,
    __files: {
      ...rawFiles,
      attachments: normalizedAttachments,
    },
  }
}

/**
 * Deterministic content hash of an agent run input, stable across object key
 * order. Used to match a live/playground run's input to an approved golden eval
 * case (`agent_eval_cases.input_key`). Computed over the DECRYPTED plaintext
 * input at write time; the resulting hex digest is stored plaintext and is
 * SQL-queryable. 64-char SHA-256 hex → fits `varchar(64)`.
 */
export function canonicalInputKey(input: unknown): string {
  return createHash('sha256').update(canonicalJson(normalizeTopLevelInput(input))).digest('hex')
}

export { canonicalJson }
