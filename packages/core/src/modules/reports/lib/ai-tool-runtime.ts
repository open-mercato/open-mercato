/**
 * Shared runtime of the reports AI tools (`ai-tools.ts` and
 * `lib/ai-builder-tools.ts`): the tool context and definition types, the
 * in-process API runner (with a test seam) and the error / row helpers.
 */
import type { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import {
  createAiApiOperationRunner,
  type AiToolExecutionContext,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'

export interface ReportsToolContext {
  tenantId: string | null
  organizationId: string | null
  userId: string | null
  container: AwilixContainer
  userFeatures: string[]
  isSuperAdmin: boolean
  apiKeySecret?: string
  sessionId?: string
  /** Record versions captured at the approval preview (set by the pending-action executor). */
  expectedRecordVersions?: Readonly<Record<string, string>>
  /** The executing tool; the API runner checks its features cover the route's. */
  tool?: { name: string; requiredFeatures?: string[] }
}

export interface ReportsToolFieldDiffDisplay {
  fieldLabels?: Record<string, string>
  before?: Record<string, unknown>
  after?: Record<string, unknown>
}

export interface ReportsToolLoadBeforeSingleRecord {
  recordId: string
  entityType: string
  recordVersion: string | null
  before: Record<string, unknown>
  after?: Record<string, unknown>
  display?: ReportsToolFieldDiffDisplay
}

export interface ReportsAiToolDefinition<TInput = unknown, TOutput = unknown> {
  name: string
  displayName?: string
  description: string
  inputSchema: z.ZodType<TInput>
  requiredFeatures?: string[]
  tags?: string[]
  isMutation?: boolean
  handler: (input: TInput, context: ReportsToolContext) => Promise<TOutput>
  loadBeforeRecord?: (input: TInput, context: ReportsToolContext) => Promise<ReportsToolLoadBeforeSingleRecord | null>
}

/** Rows handed back to the model are capped; the full result stays in the app. */
export const AI_RESULT_ROW_LIMIT = 50

export type ApiRunner = { run: ReturnType<typeof createAiApiOperationRunner>['run'] }

export function requireTenant(ctx: ReportsToolContext): void {
  if (!ctx.tenantId) throw new Error('Tenant context is required for reports.* tools')
}

/**
 * Wildcard-aware feature gate over the tool context grants (`reports.*`, `*`
 * and super-admins pass; removed / disabled features deny first).
 */
export function requireToolFeatures(ctx: ReportsToolContext, required: readonly string[]): void {
  const granted = authorizeFeatures(required, { grantedFeatures: ctx.userFeatures ?? [], unrestricted: ctx.isSuperAdmin === true })
  if (!granted) {
    const error = new Error(`Missing required features: ${required.join(', ')}`) as Error & { code?: string; status?: number }
    error.code = 'forbidden'
    error.status = 403
    throw error
  }
}

function defaultRunner(ctx: ReportsToolContext): ApiRunner {
  return createAiApiOperationRunner(ctx as unknown as AiToolExecutionContext)
}

let runnerFactory: (ctx: ReportsToolContext) => ApiRunner = defaultRunner

/** Test seam: swap the in-process API runner. */
export function setReportsAiRunnerFactory(factory: ((ctx: ReportsToolContext) => ApiRunner) | null): void {
  runnerFactory = factory ?? defaultRunner
}

/** The in-process API runner for a tool call (route ACL, folder ACL and mutation guards apply). */
export function apiRunner(ctx: ReportsToolContext): ApiRunner {
  return runnerFactory(ctx)
}

export function failure(response: { error?: string; statusCode: number; details?: unknown }, fallback: string): Error {
  const error = new Error(response.error ?? fallback) as Error & { code?: string; status?: number }
  const code = (response.details as { error?: { code?: unknown }; code?: unknown } | undefined)
  const resolved = typeof code?.code === 'string' ? code.code : typeof code?.error?.code === 'string' ? code.error.code : undefined
  if (resolved) error.code = resolved
  error.status = response.statusCode
  return error
}

export function capRows(rows: unknown): { rows: Record<string, unknown>[]; truncatedForModel: boolean } {
  const list = Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []
  return { rows: list.slice(0, AI_RESULT_ROW_LIMIT), truncatedForModel: list.length > AI_RESULT_ROW_LIMIT }
}

/**
 * The runtime sets `ctx.tool` for handlers but not for the `loadBeforeRecord`
 * calls of the approval preview and the confirm-time recheck; the API runner
 * needs it (route feature coverage), so bind the definition when it is missing.
 */
export function withToolContext<TInput, TOutput>(definition: ReportsAiToolDefinition<TInput, TOutput>): ReportsAiToolDefinition<TInput, TOutput> {
  const bind = (ctx: ReportsToolContext): ReportsToolContext => (ctx.tool ? ctx : { ...ctx, tool: definition })
  const loadBeforeRecord = definition.loadBeforeRecord
  return {
    ...definition,
    handler: (input, ctx) => definition.handler(input, bind(ctx)),
    ...(loadBeforeRecord ? { loadBeforeRecord: (input: TInput, ctx: ReportsToolContext) => loadBeforeRecord(input, bind(ctx)) } : {}),
  }
}

/** `updated_at` version the operator approved for a record, when the call runs from a confirmed pending action. */
export function approvedRecordVersion(ctx: ReportsToolContext, recordId: string): string | null {
  const versions = ctx.expectedRecordVersions
  if (!versions || !Object.prototype.hasOwnProperty.call(versions, recordId)) return null
  const version = versions[recordId]
  return typeof version === 'string' && version.length > 0 ? version : null
}
