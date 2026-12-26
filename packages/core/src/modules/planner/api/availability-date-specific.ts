import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveRequestContext } from './helpers'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  PLANNER_DATE_SPECIFIC_MAX_DATES,
  PLANNER_DATE_SPECIFIC_MAX_RULES,
  PLANNER_DATE_SPECIFIC_MAX_WINDOWS,
  isDateSpecificReplacementLimitError,
  dateSpecificBodySchema,
  resolveDateSet,
  plannerAvailabilityDateSpecificReplaceSchema,
} from '../data/validators'
import { zonedDateKey } from '../lib/availabilityTimezone'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { PlannerAvailabilityRule } from '../data/entities'
import { parseAvailabilityRuleWindow } from '../lib/availabilitySchedule'
import { assertAvailabilityWriteAccess, resolveAvailabilityActorId } from './access'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('planner').child({ component: 'availability' })

export const metadata = {
  POST: { requireAuth: true },
}
async function assertNoProtectedDates(
  ctx: CommandRuntimeContext,
  input: z.infer<typeof plannerAvailabilityDateSpecificReplaceSchema>,
  translate: Awaited<ReturnType<typeof resolveTranslations>>['translate'],
) {
  const dateSet = resolveDateSet(input)
  if (!dateSet.size) return
  const em = ctx.container.resolve('em') as EntityManager
  const rules = await findWithDecryption(
    em,
    PlannerAvailabilityRule,
    {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      kind: 'unavailability',
      deletedAt: null,
    },
    undefined,
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
  const blocked = rules.some((rule) => {
    const window = parseAvailabilityRuleWindow(rule)
    if (window.repeat !== 'once') return false
    return dateSet.has(zonedDateKey(window.startAt, rule.timezone))
  })
  if (blocked) {
    throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
  }
}

export async function POST(req: Request, context?: { auth?: AuthContext }) {
  const { translate } = await resolveTranslations()
  try {
    const ctx = await resolveRequestContext(req, context, translate)
    const payload = await req.json().catch(() => ({}))
    const normalized = normalizeDateSpecificPayload(payload)
    let input = parseScopedCommandInput(plannerAvailabilityDateSpecificReplaceSchema, normalized, ctx, translate)
    const assertDateSpecificAccess = async (candidate: typeof input) => {
      const { subjectType, subjectId, kind, isAvailable, organizationId } = candidate
      const requiresUnavailability = kind === 'unavailability' || isAvailable === false
      const access = await assertAvailabilityWriteAccess(
        ctx,
        { subjectType, subjectId, requiresUnavailability, organizationId },
        translate,
      )
      if (!access.canManageAll && !access.canManageUnavailability) {
        await assertNoProtectedDates(ctx, candidate, translate)
      }
    }
    await assertDateSpecificAccess(input)
    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        userId: resolveAvailabilityActorId(ctx.auth),
      },
      legacyOperation: 'custom',
      input: {
        resourceKind: 'planner.availability',
        resourceId: input.subjectId,
        operation: 'custom',
        mutationPayload: input,
      },
    })
    if (!guardResult.ok) return guardResult.response
    if (guardResult.modifiedPayload) {
      input = parseScopedCommandInput(plannerAvailabilityDateSpecificReplaceSchema, {
        ...input,
        ...guardResult.modifiedPayload,
        subjectId: input.subjectId,
        subjectType: input.subjectType,
        organizationId: input.organizationId,
        tenantId: input.tenantId,
      }, ctx, translate)
      await assertDateSpecificAccess(input)
    }
    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { logEntry } = await commandBus.execute('planner.availability.date-specific.replace', { input, ctx })
    await guardResult.runAfterSuccess()
    const response = NextResponse.json({ ok: true })
    if (logEntry?.undoToken && logEntry?.id && logEntry?.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'planner.availability',
          resourceId: logEntry.resourceId ?? null,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : undefined,
        })
      )
    }
    return response
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    if (err instanceof z.ZodError && isDateSpecificReplacementLimitError(err)) {
      return NextResponse.json(
        {
          error: translate(
            'planner.availability.errors.dateSpecificReplacementLimit',
            'Replace availability in smaller batches of up to {{dates}} dates, {{windows}} windows per day, and {{rules}} rules.',
            {
              dates: PLANNER_DATE_SPECIFIC_MAX_DATES,
              windows: PLANNER_DATE_SPECIFIC_MAX_WINDOWS,
              rules: PLANNER_DATE_SPECIFIC_MAX_RULES,
            },
          ),
        },
        { status: 400 },
      )
    }
    const invalid = err instanceof z.ZodError
    if (!invalid) {
      getTelemetryRuntime()?.reportError(err, { module: 'planner', code: 'planner.availability.date-specific.replace_failed' })
      logger.error('Date-specific availability replace failed', { err })
    }
    return NextResponse.json(
      { error: translate('planner.availability.errors.updateDateSpecific', 'Failed to save date-specific availability.') },
      { status: invalid ? 400 : 500 },
    )
  }
}

export const openApi = {
  tag: 'Planner',
  summary: 'Replace date-specific availability',
  methods: {
    POST: {
      summary: 'Replace date-specific availability',
      description: 'Replaces date-specific availability rules for the subject in a single request.',
      requestBody: {
        contentType: 'application/json',
        schema: dateSpecificBodySchema.partial({ tenantId: true, organizationId: true }).strict(),
      },
      responses: [
        { status: 200, description: 'Date-specific availability updated', schema: z.object({ ok: z.literal(true) }) },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 500, description: 'Unexpected error', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        {
          status: 409,
          description: 'Conflict — the subject/date availability was modified by another edit',
          schema: z.object({
            error: z.string(),
            code: z.string(),
            currentUpdatedAt: z.string(),
            expectedUpdatedAt: z.string(),
          }),
        },
      ],
    },
  },
}

type DateSpecificPayload = {
  date?: string
  dates?: string[]
  kind?: string
  isAvailable?: boolean
  [key: string]: unknown
}

function normalizeDateSpecificPayload(payload: unknown): DateSpecificPayload {
  if (!payload || typeof payload !== 'object') return {}
  const data = { ...(payload as Record<string, unknown>) } as DateSpecificPayload
  if (!data.date && Array.isArray(data.dates) && data.dates.length > 0) {
    const first = data.dates.find((value) => typeof value === 'string' && value.length > 0)
    if (first) data.date = first
  }
  if (data.isAvailable === undefined && typeof data.kind === 'string') {
    data.isAvailable = data.kind !== 'unavailability'
  }
  return data
}
