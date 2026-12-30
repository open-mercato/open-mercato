/**
 * Browser-safe Zod schemas and pure types for workflow `CALL_API` mocks.
 *
 * Kept separate from `api-mock-context.ts` so client-reachable modules
 * (`data/validators.ts`, `api/openapi.ts`, `index.ts`) never pull in
 * `node:async_hooks`.
 */

import { z } from 'zod'

export const WORKFLOW_API_MOCK_MAX_RULES = 50
export const WORKFLOW_API_MOCK_MAX_URL_LENGTH = 4096
export const WORKFLOW_API_MOCK_MAX_PATTERN_LENGTH = 512
export const WORKFLOW_API_MOCK_MAX_WILDCARDS = 16
export const WORKFLOW_API_MOCK_MAX_MATCH_WORK = 65_536
export const WORKFLOW_API_MOCK_UNMATCHED_JOURNAL_MAX = 50
export const WORKFLOW_API_MOCK_REDACTED_VALUE = '[REDACTED]'

export const workflowApiMockMethodSchema = z
  .string()
  .trim()
  .min(1)
  .max(16)

export const workflowApiMockMatchModeSchema = z.enum(['strict', 'ordered', 'any'])
export type WorkflowApiMockMatchMode = z.infer<typeof workflowApiMockMatchModeSchema>

export const workflowApiMockResponseSchema = z.object({
  status: z.number().int().min(100).max(599).default(200),
  statusText: z.string().max(128).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
}).strict()
export type WorkflowApiMockResponse = z.infer<typeof workflowApiMockResponseSchema>

const workflowApiMockRuleBaseSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  method: workflowApiMockMethodSchema.optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  urlPrefix: z.string().trim().min(1).max(2048).optional(),
  urlPattern: z.string().trim().min(1).max(WORKFLOW_API_MOCK_MAX_PATTERN_LENGTH).optional(),
  stepId: z.string().trim().min(1).max(200).optional(),
  activityId: z.string().trim().min(1).max(200).optional(),
  match: workflowApiMockMatchModeSchema.optional(),
  times: z.number().int().min(1).max(1000).optional(),
  required: z.boolean().optional(),
  response: workflowApiMockResponseSchema.optional(),
  status: z.number().int().min(100).max(599).optional(),
  statusText: z.string().max(128).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
  error: z.string().trim().min(1).max(1000).optional(),
  retriable: z.boolean().optional(),
}).strict()

export const workflowApiMockRuleSchema = workflowApiMockRuleBaseSchema.superRefine((rule, ctx) => {
  const hasUrlMatcher =
    rule.url !== undefined ||
    rule.urlPrefix !== undefined ||
    rule.urlPattern !== undefined
  if (!hasUrlMatcher) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'API mock rule must specify at least one of url, urlPrefix, or urlPattern',
      path: ['url'],
    })
  }

  const hasShorthandResponse =
    rule.status !== undefined ||
    rule.statusText !== undefined ||
    rule.headers !== undefined ||
    rule.body !== undefined
  const hasResponse = rule.response !== undefined || hasShorthandResponse
  const hasError = rule.error !== undefined

  if (hasResponse && hasError) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'API mock rule cannot declare both a response and an error',
      path: ['error'],
    })
  }

  if (!hasResponse && !hasError) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'API mock rule must declare either a response (response/status/body) or an error',
      path: ['response'],
    })
  }

  if (rule.urlPattern !== undefined) {
    const wildcardCount = (rule.urlPattern.match(/\*/g) ?? []).length
    if (wildcardCount > WORKFLOW_API_MOCK_MAX_WILDCARDS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `urlPattern may contain at most ${WORKFLOW_API_MOCK_MAX_WILDCARDS} wildcards`,
        path: ['urlPattern'],
      })
    }
  }
})

export type WorkflowApiMockRuleInput = z.input<typeof workflowApiMockRuleSchema>

export const workflowApiMocksInputSchema = z
  .array(workflowApiMockRuleSchema)
  .max(WORKFLOW_API_MOCK_MAX_RULES)

export type WorkflowApiMocksInput = z.input<typeof workflowApiMocksInputSchema>
