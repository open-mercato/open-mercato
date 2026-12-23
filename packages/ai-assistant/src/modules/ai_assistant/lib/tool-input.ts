import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import { loadDictionary, resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { z } from 'zod'
import { createFallbackTranslator, getZodIssueTranslation, type TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import type { AiToolDefinition } from './types'

export type ToolInputParseResult =
  | { success: true; data: unknown }
  | { success: false; error: string }

export type StagedToolInputResult =
  | { success: true; input: Record<string, unknown> }
  | { success: false; error: string }

export function readToolAttachmentIds(input: unknown): string[] {
  if (!input || typeof input !== 'object' || !('attachmentIds' in input)) return []
  const ids = input.attachmentIds
  if (!Array.isArray(ids)) return []
  return ids.filter((value): value is string => typeof value === 'string' && value.length > 0)
}

function stripEmptyStrings(input: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string' && value.trim() === '') continue
    result[key] = value
  }
  return result
}

/**
 * Strip empty strings from object values so LLM-generated `""` for optional
 * fields becomes `undefined` (passes `.optional()` Zod validators).
 */
function sanitizeEmptyStrings(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  return stripEmptyStrings(input as Record<string, unknown>)
}

function formatToolInputError(
  issues: z.ZodIssue[],
  translate?: TranslateWithFallbackFn,
): { success: false; error: string } {
  const errorMessages = issues.map((issue) => {
    const message = translate ? getZodIssueTranslation(issue) : null
    const text = message && translate ? translate(message.key, message.fallback) : issue.message
    return `${issue.path.join('.')}: ${text}`
  }).join('; ')
  return { success: false, error: `Invalid input: ${errorMessages || 'Validation failed'}` }
}

async function resolveToolInputError(
  issues: z.ZodIssue[],
  locale?: Locale,
): Promise<{ success: false; error: string }> {
  if (!issues.some(getZodIssueTranslation)) return formatToolInputError(issues)
  const translate = locale
    ? createFallbackTranslator(await loadDictionary(locale))
    : (await resolveTranslations()).translate
  return formatToolInputError(issues, translate)
}

/**
 * Sanitize model-generated tool input and validate it against the tool's
 * schema, the way direct tool execution does before calling the handler.
 */
export function parseToolInput(
  inputSchema: AiToolDefinition['inputSchema'],
  input: unknown,
): ToolInputParseResult {
  const parsed = inputSchema.safeParse(sanitizeEmptyStrings(input))
  return parsed.success ? { success: true, data: parsed.data } : formatToolInputError(parsed.error.issues)
}

export async function parseLocalizedToolInput(
  inputSchema: AiToolDefinition['inputSchema'],
  input: unknown,
  locale?: Locale,
): Promise<ToolInputParseResult> {
  const parsed = inputSchema.safeParse(sanitizeEmptyStrings(input))
  return parsed.success ? { success: true, data: parsed.data } : resolveToolInputError(parsed.error.issues, locale)
}

function validateStagedInput(inputSchema: AiToolDefinition['inputSchema'], input: Record<string, unknown>) {
  if (inputSchema.safeParse(input).success) return { success: true, input } as const
  const sanitizedInput = stripEmptyStrings(input)
  const parsed = inputSchema.safeParse(sanitizedInput)
  return parsed.success
    ? { success: true, input: sanitizedInput } as const
    : { success: false, issues: parsed.error.issues } as const
}

/**
 * Resolve the input to stage for an approval-gated mutation. Input the tool
 * schema already accepts is staged as sent, matching the confirm-time
 * re-parse. Other input gets blank-string cleanup and validation.
 */
export function resolveStagedToolInput(
  inputSchema: AiToolDefinition['inputSchema'],
  input: Record<string, unknown>,
): StagedToolInputResult {
  const parsed = validateStagedInput(inputSchema, input)
  return parsed.success ? parsed : formatToolInputError(parsed.issues)
}

export async function resolveLocalizedStagedToolInput(
  inputSchema: AiToolDefinition['inputSchema'],
  input: Record<string, unknown>,
): Promise<StagedToolInputResult> {
  const parsed = validateStagedInput(inputSchema, input)
  return parsed.success ? parsed : resolveToolInputError(parsed.issues)
}
