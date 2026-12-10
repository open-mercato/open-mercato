import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { Dictionary } from '@open-mercato/core/modules/dictionaries/data/entities'
import { resolveDictionariesRouteContext } from '@open-mercato/core/modules/dictionaries/api/context'
import {
  reorderDictionaryEntriesCommandSchema,
  reorderDictionaryEntriesSchema,
  type ReorderDictionaryEntriesCommandInput,
} from '@open-mercato/core/modules/dictionaries/data/validators'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  dictionaryIdParamsSchema,
  dictionariesErrorSchema,
  dictionariesOkSchema,
  dictionariesTag,
  reorderEntriesRequestSchema,
} from '../../../openapi'
import { resolveDictionaryActorId } from '../../../context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('dictionaries').child({ component: 'entries-api' })

const paramsSchema = z.object({ dictionaryId: z.string().uuid() })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['dictionaries.manage'] },
}

export async function POST(req: Request, ctx: { params?: { dictionaryId?: string } }) {
  try {
    const context = await resolveDictionariesRouteContext(req)
    if (!context.auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const { dictionaryId } = paramsSchema.parse({ dictionaryId: ctx.params?.dictionaryId })

    if (!context.organizationId) {
      throw new CrudHttpError(400, { error: context.translate('dictionaries.errors.organization_required', 'Organization context is required') })
    }
    const dictionaryEm = context.em.fork()
    const dictionary = await findOneWithDecryption(
      dictionaryEm,
      Dictionary,
      {
        id: dictionaryId,
        organizationId: context.organizationId,
        tenantId: context.tenantId,
        deletedAt: null,
      },
      undefined,
      { tenantId: context.tenantId, organizationId: context.organizationId },
    )
    if (!dictionary) {
      throw new CrudHttpError(404, { error: context.translate('dictionaries.errors.not_found', 'Dictionary not found') })
    }

    let payload = reorderDictionaryEntriesSchema.parse(await readJsonSafe(req, {}))
    const guardUserId = resolveDictionaryActorId(context.auth)
    const guardResult = await runRouteMutationGuards({
      container: context.container,
      req,
      auth: {
        tenantId: context.tenantId,
        organizationId: context.organizationId,
        userId: guardUserId,
      },
      input: {
        resourceKind: 'dictionaries.dictionary',
        resourceId: dictionaryId,
        operation: 'custom',
        mutationPayload: payload,
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      payload = reorderDictionaryEntriesSchema.parse(guardResult.modifiedPayload)
    }

    const commandInput = reorderDictionaryEntriesCommandSchema.parse({
      dictionaryId,
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      entries: payload.entries,
    } satisfies ReorderDictionaryEntriesCommandInput)

    const commandBus = context.container.resolve('commandBus') as CommandBus
    const { logEntry } = await commandBus.execute<ReorderDictionaryEntriesCommandInput, { dictionaryId: string; updatedIds: string[] }>(
      'dictionaries.entries.reorder',
      {
        input: commandInput,
        ctx: context.ctx,
      },
    )

    await guardResult.runAfterSuccess()

    const response = NextResponse.json({ ok: true })
    if (logEntry?.undoToken && logEntry.id && logEntry.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'dictionaries.dictionary',
          resourceId: logEntry.resourceId ?? dictionaryId,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : new Date().toISOString(),
        }),
      )
    }
    return response
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    if (err instanceof z.ZodError) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ error: translate('errors.invalid_input', 'Invalid input'), details: err.issues }, { status: 400 })
    }
    logger.error('Failed to reorder dictionary entries', { err })
    return NextResponse.json({ error: 'Failed to reorder dictionary entries' }, { status: 500 })
  }
}

const reorderPostDoc: OpenApiMethodDoc = {
  summary: 'Reorder dictionary entries',
  description: 'Updates the position of dictionary entries for drag-and-drop reordering.',
  tags: [dictionariesTag],
  requestBody: {
    contentType: 'application/json',
    schema: reorderEntriesRequestSchema,
    description: 'Array of entry IDs with their new positions.',
  },
  responses: [
    { status: 200, description: 'Entries reordered.', schema: dictionariesOkSchema },
  ],
  errors: [
    { status: 400, description: 'Validation failed', schema: dictionariesErrorSchema },
    { status: 401, description: 'Authentication required', schema: dictionariesErrorSchema },
    { status: 404, description: 'Dictionary not found', schema: dictionariesErrorSchema },
    { status: 500, description: 'Failed to reorder entries', schema: dictionariesErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dictionariesTag,
  summary: 'Reorder dictionary entries',
  pathParams: dictionaryIdParamsSchema,
  methods: {
    POST: reorderPostDoc,
  },
}
