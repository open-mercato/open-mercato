import { z } from 'zod'
import { canonicalJson } from './canonicalJson'
import type { Json } from './types'

/**
 * The shape of a case's tool mocks, shared by the eval-set file, the case API,
 * import and the backend editor. Browser-safe: no `node:*`, no server imports.
 */
export const EVAL_CASE_MAX_TOOL_MOCKS = 100
export const EVAL_CASE_MOCKS_MAX_BYTES = 262144
export const EVAL_MOCK_ID_MAX_LENGTH = 210
export const EVAL_MOCK_TOOL_MAX_LENGTH = 200
export const EVAL_MOCK_ERROR_MAX_LENGTH = 2000

export const EVAL_CASE_MOCKS_ISSUE = {
  outputOrError: 'output_or_error',
  strictArgsRequired: 'strict_args_required',
  argsNotAllowed: 'args_not_allowed',
  duplicateId: 'duplicate_id',
  tooLarge: 'too_large',
} as const

export type EvalCaseMocksIssueCode = (typeof EVAL_CASE_MOCKS_ISSUE)[keyof typeof EVAL_CASE_MOCKS_ISSUE]

export type EvalToolMockMatch = 'strict' | 'ordered' | 'any'

/** One hand-authored mock as an eval-set file or a frozen manifest declares it. */
export type EvalToolMockInput = {
  id?: string
  tool: string
  match?: EvalToolMockMatch
  args?: unknown
  output?: unknown
  error?: string
  required?: boolean
}

export type EvalCaseMocksInput = {
  match?: EvalToolMockMatch
  tools: ReadonlyArray<EvalToolMockInput>
}

/** The frozen form: case default applied, ids filled in, `required` explicit. */
export type NormalizedToolMock = {
  id: string
  tool: string
  match: EvalToolMockMatch
  args?: unknown
  output?: unknown
  error?: string
  required: boolean
}

export type StoredCaseMocks = { tools: NormalizedToolMock[] }

/**
 * Applies the case default match mode and fills in missing ids
 * (`<tool>#<n>`, `n` = the mock's 0-based index among this case's mocks for
 * that tool). File order is kept: it is meaningful for `ordered` mocks and for
 * repeated `strict` mocks.
 */
export function normalizeCaseMocks(mocks: EvalCaseMocksInput): NormalizedToolMock[] {
  const caseDefault = mocks.match ?? 'strict'
  const perTool = new Map<string, number>()
  return mocks.tools.map((mock) => {
    const index = perTool.get(mock.tool) ?? 0
    perTool.set(mock.tool, index + 1)
    const normalized: NormalizedToolMock = {
      id: mock.id ?? `${mock.tool}#${index}`,
      tool: mock.tool,
      match: mock.match ?? caseDefault,
      required: mock.required === true,
    }
    if (mock.args !== undefined) normalized.args = mock.args
    if (mock.output !== undefined) normalized.output = mock.output
    if (mock.error !== undefined) normalized.error = mock.error
    return normalized
  })
}

export const jsonValueSchema: z.ZodType<Json> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
)

const toolMockMatchSchema = z.enum(['strict', 'ordered', 'any'])

export const evalSetFileToolMockSchema = z
  .object({
    id: z.string().min(1).max(EVAL_MOCK_ID_MAX_LENGTH).optional(),
    tool: z.string().min(1).max(EVAL_MOCK_TOOL_MAX_LENGTH),
    match: toolMockMatchSchema.optional(),
    args: jsonValueSchema.optional(),
    output: jsonValueSchema.optional(),
    error: z.string().min(1).max(EVAL_MOCK_ERROR_MAX_LENGTH).optional(),
    required: z.boolean().optional(),
  })
  .strict()

export const evalSetFileCaseMocksSchema = z
  .object({
    match: toolMockMatchSchema.optional(),
    tools: z.array(evalSetFileToolMockSchema).min(1).max(EVAL_CASE_MAX_TOOL_MOCKS),
  })
  .strict()
  .superRefine((mocks, ctx) => {
    const caseDefault = mocks.match ?? 'strict'
    mocks.tools.forEach((mock, index) => {
      const hasOutput = mock.output !== undefined
      const hasError = mock.error !== undefined
      if (hasOutput === hasError) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools', index, hasOutput ? 'error' : 'output'],
          message: 'a mock must declare exactly one of output or error',
          params: { code: EVAL_CASE_MOCKS_ISSUE.outputOrError },
        })
      }
      const effective = mock.match ?? caseDefault
      if (effective === 'strict' && mock.args === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools', index, 'args'],
          message: 'a strict mock must declare args',
          params: { code: EVAL_CASE_MOCKS_ISSUE.strictArgsRequired },
        })
      }
      if (effective !== 'strict' && mock.args !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools', index, 'args'],
          message: `args are ignored by "${effective}" matching and must be omitted`,
          params: { code: EVAL_CASE_MOCKS_ISSUE.argsNotAllowed },
        })
      }
    })
    const seen = new Set<string>()
    normalizeCaseMocks(mocks).forEach((mock, index) => {
      if (seen.has(mock.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools', index, 'id'],
          message: `duplicate mock id "${mock.id}"`,
          params: { code: EVAL_CASE_MOCKS_ISSUE.duplicateId },
        })
      }
      seen.add(mock.id)
    })
  })

export type EvalSetFileCaseMocks = z.infer<typeof evalSetFileCaseMocksSchema>

/**
 * The only way to produce the value stored on an eval case (and its count), so
 * equivalent spellings always compare and hash the same.
 */
export function toStoredCaseMocks(
  input: EvalCaseMocksInput | null | undefined,
): { mocks: StoredCaseMocks | null; mockCount: number } {
  if (!input || input.tools.length === 0) return { mocks: null, mockCount: 0 }
  const tools = normalizeCaseMocks(input)
  return { mocks: { tools }, mockCount: tools.length }
}

export function storedCaseMocksBytes(input: EvalCaseMocksInput): number {
  return new TextEncoder().encode(canonicalJson(toStoredCaseMocks(input).mocks)).length
}

export function caseMocksTooLargeMessage(bytes: number): string {
  return `mocks are ${bytes} bytes, above the ${EVAL_CASE_MOCKS_MAX_BYTES}-byte limit per case`
}

/** The file-format rules plus the per-case size limit of the stored value. */
export const caseMocksSchema = evalSetFileCaseMocksSchema.superRefine((mocks, ctx) => {
  const bytes = storedCaseMocksBytes(mocks)
  if (bytes > EVAL_CASE_MOCKS_MAX_BYTES) {
    ctx.addIssue({
      code: 'custom',
      path: [],
      message: caseMocksTooLargeMessage(bytes),
      params: { code: EVAL_CASE_MOCKS_ISSUE.tooLarge },
    })
  }
})
