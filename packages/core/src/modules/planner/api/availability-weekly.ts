import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveRequestContext } from './helpers'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { plannerAvailabilityWeeklyReplaceSchema } from '../data/validators'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { assertAvailabilityWriteAccess, resolveAvailabilityActorId } from './access'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('planner').child({ component: 'availability' })

export const metadata = {
  POST: { requireAuth: true },
}

export async function POST(req: Request, context?: { auth?: AuthContext }) {
  const { translate } = await resolveTranslations()
  try {
    const ctx = await resolveRequestContext(req, context, translate)
    const payload = await req.json().catch(() => ({}))
    let input = parseScopedCommandInput(plannerAvailabilityWeeklyReplaceSchema, payload, ctx, translate)
    await assertAvailabilityWriteAccess(
      ctx,
      {
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        organizationId: input.organizationId,
      },
      translate,
    )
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
      input = parseScopedCommandInput(plannerAvailabilityWeeklyReplaceSchema, {
        ...input,
        ...guardResult.modifiedPayload,
        subjectId: input.subjectId,
        subjectType: input.subjectType,
        organizationId: input.organizationId,
        tenantId: input.tenantId,
      }, ctx, translate)
    }
    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { logEntry } = await commandBus.execute('planner.availability.weekly.replace', { input, ctx })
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
    const invalid = err instanceof z.ZodError
    if (!invalid) {
      getTelemetryRuntime()?.reportError(err, { module: 'planner', code: 'planner.availability.weekly.replace_failed' })
      logger.error('Weekly availability replace failed', { err })
    }
    return NextResponse.json(
      { error: translate('planner.availability.errors.updateWeekly', 'Failed to save weekly availability.') },
      { status: invalid ? 400 : 500 },
    )
  }
}

export const openApi = {
  tag: 'Planner',
  summary: 'Replace weekly availability',
  methods: {
    POST: {
      summary: 'Replace weekly availability',
      description: 'Replaces weekly availability rules for the subject in a single request.',
      requestBody: {
        contentType: 'application/json',
        schema: plannerAvailabilityWeeklyReplaceSchema.partial({ tenantId: true, organizationId: true }).strict(),
      },
      responses: [
        { status: 200, description: 'Weekly availability updated', schema: z.object({ ok: z.literal(true) }) },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 500, description: 'Unexpected error', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        {
          status: 409,
          description: 'Optimistic lock conflict',
          schema: z.object({
            error: z.string(),
            code: z.literal('optimistic_lock_conflict'),
            currentUpdatedAt: z.string(),
            expectedUpdatedAt: z.string(),
          }),
        },
      ],
    },
  },
}
