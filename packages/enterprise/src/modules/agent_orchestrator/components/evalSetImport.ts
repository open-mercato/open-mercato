import { parse as parseYaml } from 'yaml'

export type EvalSetImportFormat = 'json' | 'yaml' | 'auto'

export type EvalSetImportCounts = { cases: number; assertions: number }

export type EvalSetImportIssue = { code: string; path: string; message: string }

export type EvalSetImportOutcome =
  | {
      kind: 'imported'
      agentId: string
      created: EvalSetImportCounts
      updated: EvalSetImportCounts
      unchanged: EvalSetImportCounts
    }
  | { kind: 'invalid'; issues: EvalSetImportIssue[] }
  | { kind: 'conflict'; caseKeys: string[] }
  | { kind: 'tooLarge' }
  | { kind: 'forbidden' }
  | { kind: 'error' }

export const EVAL_SET_DOWNGRADED_HEADER = 'x-om-eval-set-downgraded'

export function evalSetImportFormatFromName(fileName: string | null | undefined): EvalSetImportFormat {
  const lower = (fileName ?? '').toLowerCase()
  if (lower.endsWith('.json')) return 'json'
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml'
  return 'auto'
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function readCounts(value: unknown): EvalSetImportCounts {
  const record = asRecord(value)
  const cases = typeof record?.cases === 'number' ? record.cases : 0
  const assertions = typeof record?.assertions === 'number' ? record.assertions : 0
  return { cases, assertions }
}

function readIssues(value: unknown): EvalSetImportIssue[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const record = asRecord(entry)
    if (!record) return []
    return [
      {
        code: typeof record.code === 'string' ? record.code : '',
        path: typeof record.path === 'string' ? record.path : '',
        message: typeof record.message === 'string' ? record.message : '',
      },
    ]
  })
}

/** Maps a POST /eval-sets/import response to what the import dialog shows. */
export function readEvalSetImportResponse(status: number, body: unknown): EvalSetImportOutcome {
  const record = asRecord(body)
  if (status >= 200 && status < 300 && record) {
    return {
      kind: 'imported',
      agentId: typeof record.agentId === 'string' ? record.agentId : '',
      created: readCounts(record.created),
      updated: readCounts(record.updated),
      unchanged: readCounts(record.unchanged),
    }
  }
  if (status === 409 && record?.code === 'eval_set_cases_conflict') {
    const caseKeys = Array.isArray(record.caseKeys)
      ? record.caseKeys.filter((entry): entry is string => typeof entry === 'string')
      : []
    return { kind: 'conflict', caseKeys }
  }
  if (status === 422) return { kind: 'invalid', issues: readIssues(record?.issues) }
  if (status === 413) return { kind: 'tooLarge' }
  if (status === 403) return { kind: 'forbidden' }
  return { kind: 'error' }
}

/** Decodes the `x-om-eval-set-downgraded` header (URI-encoded, comma-separated keys). */
export function readDowngradedAssertionKeys(header: string | null): string[] {
  if (!header) return []
  return header
    .split(',')
    .map((part) => {
      try {
        return decodeURIComponent(part.trim())
      } catch {
        return part.trim()
      }
    })
    .filter((key) => key.length > 0)
}

/**
 * Reads the top-level `agentId` of a JSON or YAML eval-set text without
 * validating the rest (the import route does that). Returns null when the text
 * does not parse, so the server answers with its own field-level issues.
 */
export function peekEvalSetAgentId(text: string, format: EvalSetImportFormat): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const looksLikeJson = format === 'json' || (format === 'auto' && trimmed.startsWith('{'))
  try {
    const parsed: unknown = looksLikeJson ? JSON.parse(trimmed) : parseYaml(trimmed, { maxAliasCount: 0 })
    const record = asRecord(parsed)
    return typeof record?.agentId === 'string' ? record.agentId : null
  } catch {
    return null
  }
}
