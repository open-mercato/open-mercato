import {
  EVAL_CASE_MOCKS_ISSUE,
  caseMocksSchema,
  toStoredCaseMocks,
  type EvalToolMockInput,
  type EvalToolMockMatch,
  type StoredCaseMocks,
} from './caseMocks'
import { canonicalJson } from './canonicalJson'

/**
 * The editor's form state: every JSON field stays the text the author typed, so
 * switching modes or tools never loses input. Browser-safe.
 */
export type MockRowDraft = {
  rowKey: string
  id: string
  tool: string
  match: EvalToolMockMatch
  argsText: string
  resultType: 'output' | 'error'
  outputText: string
  errorText: string
  required: boolean
}

export type MocksDraft =
  | { mode: 'visual'; rows: MockRowDraft[] }
  | { mode: 'json'; text: string }

export type MocksDraftError = {
  /** Dotted path under `mocks`, e.g. `tools.0.args`; empty for the whole value. */
  path: string
  code: 'invalid_json' | 'invalid' | 'required' | (typeof EVAL_CASE_MOCKS_ISSUE)[keyof typeof EVAL_CASE_MOCKS_ISSUE]
}

export type MocksDraftResult =
  | { ok: true; mocks: StoredCaseMocks | null }
  | { ok: false; errors: MocksDraftError[] }

let rowSequence = 0

export function createMockRow(overrides: Partial<MockRowDraft> = {}): MockRowDraft {
  rowSequence += 1
  return {
    rowKey: `mock-row-${rowSequence}`,
    id: '',
    tool: '',
    match: 'strict',
    argsText: '{}',
    resultType: 'output',
    outputText: '{}',
    errorText: '',
    required: false,
    ...overrides,
  }
}

function printJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function rowsFromValue(value: unknown): MockRowDraft[] | null {
  if (value === null || value === undefined) return []
  if (!isRecord(value) || !Array.isArray(value.tools) || !value.tools.every(isRecord)) return null
  const caseDefault = value.match === 'ordered' || value.match === 'any' ? value.match : 'strict'
  return value.tools.map((mock: Record<string, unknown>) => {
    const match = mock.match === 'strict' || mock.match === 'ordered' || mock.match === 'any' ? mock.match : caseDefault
    const isError = typeof mock.error === 'string'
    return createMockRow({
      id: typeof mock.id === 'string' ? mock.id : '',
      tool: typeof mock.tool === 'string' ? mock.tool : '',
      match,
      argsText: mock.args === undefined ? '{}' : printJson(mock.args),
      resultType: isError ? 'error' : 'output',
      outputText: mock.output === undefined ? '{}' : printJson(mock.output),
      errorText: isError ? String(mock.error) : '',
      required: mock.required === true,
    })
  })
}

export function createMocksDraft(value: unknown): MocksDraft {
  return { mode: 'visual', rows: rowsFromValue(value) ?? [] }
}

function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

function assembleRows(rows: ReadonlyArray<MockRowDraft>): { value: unknown; errors: MocksDraftError[] } {
  const errors: MocksDraftError[] = []
  const usedIds = new Set(rows.map((row) => row.id).filter(Boolean))
  const tools = rows.map((row, index) => {
    const tool = row.tool.trim()
    if (!tool) errors.push({ path: `tools.${index}.tool`, code: 'required' })
    let id = row.id
    if (!id) {
      let next = 0
      while (usedIds.has(`${tool}#${next}`)) next += 1
      id = `${tool}#${next}`
      usedIds.add(id)
    }
    const mock: EvalToolMockInput = { id, tool, match: row.match, required: row.required }
    if (row.match === 'strict') {
      const args = parseJsonText(row.argsText)
      if (args.ok) mock.args = args.value
      else errors.push({ path: `tools.${index}.args`, code: 'invalid_json' })
    }
    if (row.resultType === 'error') {
      if (!row.errorText.trim()) errors.push({ path: `tools.${index}.error`, code: 'required' })
      mock.error = row.errorText
    } else {
      const output = parseJsonText(row.outputText)
      if (output.ok) mock.output = output.value
      else errors.push({ path: `tools.${index}.output`, code: 'invalid_json' })
    }
    return mock
  })
  return { value: tools.length > 0 ? { tools } : null, errors }
}

function validateValue(value: unknown): MocksDraftResult {
  if (value === null || value === undefined) return { ok: true, mocks: null }
  const parsed = caseMocksSchema.safeParse(value)
  if (parsed.success) return { ok: true, mocks: toStoredCaseMocks(parsed.data).mocks }
  return {
    ok: false,
    errors: parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      code:
        issue.code === 'custom' && typeof issue.params?.code === 'string'
          ? (issue.params.code as MocksDraftError['code'])
          : 'invalid',
    })),
  }
}

function readDraftValue(draft: MocksDraft): { value: unknown; errors: MocksDraftError[] } {
  if (draft.mode === 'visual') return assembleRows(draft.rows)
  if (!draft.text.trim()) return { value: null, errors: [] }
  const parsed = parseJsonText(draft.text)
  return parsed.ok ? { value: parsed.value, errors: [] } : { value: null, errors: [{ path: '', code: 'invalid_json' }] }
}

export function buildMocksFromDraft(draft: MocksDraft): MocksDraftResult {
  const { value, errors } = readDraftValue(draft)
  return errors.length > 0 ? { ok: false, errors } : validateValue(value)
}

/** Switches modes; refuses (with the reasons) when the current text cannot be carried over. */
export function switchMocksMode(
  draft: MocksDraft,
  mode: MocksDraft['mode'],
): { ok: true; draft: MocksDraft } | { ok: false; errors: MocksDraftError[] } {
  if (draft.mode === mode) return { ok: true, draft }
  const { value, errors } = readDraftValue(draft)
  if (errors.some((error) => error.code === 'invalid_json')) return { ok: false, errors }
  if (mode === 'json') return { ok: true, draft: { mode, text: value === null ? '' : printJson(value) } }
  const rows = rowsFromValue(value)
  return rows ? { ok: true, draft: { mode, rows } } : { ok: false, errors: [{ path: '', code: 'invalid' }] }
}

export function sameStoredMocks(left: unknown, right: unknown): boolean {
  return canonicalJson(left ?? null) === canonicalJson(right ?? null)
}

function hasSecretKey(value: unknown, isSecretKey: (key: string) => boolean): boolean {
  if (Array.isArray(value)) return value.some((entry) => hasSecretKey(entry, isSecretKey))
  if (!isRecord(value)) return false
  return Object.entries(value).some(([key, entry]) => isSecretKey(key) || hasSecretKey(entry, isSecretKey))
}

export function draftHasSecretKey(draft: MocksDraft, isSecretKey: (key: string) => boolean): boolean {
  const texts = draft.mode === 'json' ? [draft.text] : draft.rows.flatMap((row) => [row.argsText, row.outputText])
  return texts.some((text) => {
    const parsed = parseJsonText(text)
    return parsed.ok && hasSecretKey(parsed.value, isSecretKey)
  })
}

export function draftToolNames(draft: MocksDraft): string[] {
  if (draft.mode === 'visual') return draft.rows.map((row) => row.tool.trim()).filter(Boolean)
  const parsed = parseJsonText(draft.text)
  return parsed.ok ? (rowsFromValue(parsed.value) ?? []).map((row) => row.tool).filter(Boolean) : []
}
