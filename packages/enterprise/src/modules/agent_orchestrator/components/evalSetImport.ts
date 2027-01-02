import { parse as parseYaml } from 'yaml'

export type EvalSetImportFormat = 'json' | 'yaml' | 'auto'

export type EvalSetImportCounts = { cases: number; assertions: number }

export type EvalSetImportOmitted = { fixtures: string[] }

export type EvalSetImportWarning = { code: string; caseKeys: string[]; message: string }

export type EvalSetImportIssue = { code: string; path: string; message: string }

export type EvalSetImportOutcome =
  | {
      kind: 'imported'
      agentId: string
      created: EvalSetImportCounts
      updated: EvalSetImportCounts
      unchanged: EvalSetImportCounts
      omitted?: EvalSetImportOmitted
      warnings?: EvalSetImportWarning[]
    }
  | { kind: 'invalid'; issues: EvalSetImportIssue[] }
  | { kind: 'conflict'; caseKeys: string[] }
  | { kind: 'tooLarge' }
  | { kind: 'forbidden' }
  | { kind: 'contentForbidden' }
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

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function readOmitted(value: unknown): EvalSetImportOmitted | undefined {
  const record = asRecord(value)
  if (!record) return undefined
  const fixtures = readStringList(record.fixtures)
  return fixtures.length > 0 ? { fixtures } : undefined
}

function readWarnings(value: unknown): EvalSetImportWarning[] | undefined {
  if (!Array.isArray(value)) return undefined
  const warnings = value.flatMap((entry) => {
    const record = asRecord(entry)
    if (!record || typeof record.code !== 'string') return []
    return [
      {
        code: record.code,
        caseKeys: readStringList(record.caseKeys),
        message: typeof record.message === 'string' ? record.message : '',
      },
    ]
  })
  return warnings.length > 0 ? warnings : undefined
}

/** Maps a POST /eval-sets/import response to what the import dialog shows. */
export function readEvalSetImportResponse(status: number, body: unknown): EvalSetImportOutcome {
  const record = asRecord(body)
  if (status >= 200 && status < 300 && record) {
    const omitted = readOmitted(record.omitted)
    const warnings = readWarnings(record.warnings)
    return {
      kind: 'imported',
      agentId: typeof record.agentId === 'string' ? record.agentId : '',
      created: readCounts(record.created),
      updated: readCounts(record.updated),
      unchanged: readCounts(record.unchanged),
      ...(omitted ? { omitted } : {}),
      ...(warnings ? { warnings } : {}),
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
  if (status === 403) return { kind: record?.code === 'run_content_forbidden' ? 'contentForbidden' : 'forbidden' }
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

function parseEvalSetTextForPeek(text: string, format: EvalSetImportFormat): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const looksLikeJson = format === 'json' || (format === 'auto' && trimmed.startsWith('{'))
  try {
    const parsed: unknown = looksLikeJson ? JSON.parse(trimmed) : parseYaml(trimmed, { maxAliasCount: 0 })
    return asRecord(parsed)
  } catch {
    return null
  }
}

/**
 * Reads the top-level `agentId` of a JSON or YAML eval-set text without
 * validating the rest (the import route does that). Returns null when the text
 * does not parse, so the server answers with its own field-level issues.
 */
export function peekEvalSetAgentId(text: string, format: EvalSetImportFormat): string | null {
  const record = parseEvalSetTextForPeek(text, format)
  return typeof record?.agentId === 'string' ? record.agentId : null
}

function caseKeyOf(item: Record<string, unknown>, index: number): string {
  return typeof item.key === 'string' && item.key.length > 0 ? item.key : `#${index + 1}`
}

/**
 * Inspects JSON or YAML eval-set text to detect file-only `fixtures` on cases so
 * the import dialog can warn before submission that they are not stored.
 */
export function peekEvalSetFileOnlyFields(text: string, format: EvalSetImportFormat): EvalSetImportOmitted {
  const record = parseEvalSetTextForPeek(text, format)
  if (!record || !Array.isArray(record.cases)) return { fixtures: [] }
  const fixtures: string[] = []
  record.cases.forEach((entry, index) => {
    const item = asRecord(entry)
    if (!item) return
    const fixtureObj = asRecord(item.fixtures)
    if (fixtureObj && (fixtureObj.tools !== undefined || fixtureObj.model !== undefined)) {
      fixtures.push(caseKeyOf(item, index))
    }
  })
  return { fixtures }
}

export type EvalSetImportMocksPreview = Array<{ caseKey: string; tools: string[] }>

/** Lists the cases of an eval-set text that carry mocks, with the mocked tool names. */
export function peekEvalSetMocks(text: string, format: EvalSetImportFormat): EvalSetImportMocksPreview {
  const record = parseEvalSetTextForPeek(text, format)
  if (!record || !Array.isArray(record.cases)) return []
  return record.cases.flatMap((entry, index) => {
    const item = asRecord(entry)
    const mocks = asRecord(item?.mocks)?.tools
    if (!item || !Array.isArray(mocks) || mocks.length === 0) return []
    const tools = mocks.map((mock) => asRecord(mock)?.tool).filter((tool): tool is string => typeof tool === 'string')
    return [{ caseKey: caseKeyOf(item, index), tools }]
  })
}
