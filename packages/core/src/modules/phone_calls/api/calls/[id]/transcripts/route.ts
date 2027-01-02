import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { PHONE_CALL_RESOURCE_KIND } from '@open-mercato/shared/modules/phone_calls/types'
import type { EraseTranscriptsInput } from '../../../../data/validators'
import type { EraseTranscriptsResult } from '../../../../commands/transcripts'
import {
  buildCrudErrorResponse,
  buildNarrowedCallScope,
  callNotFoundResponse,
  findReadablePhoneCall,
  resolvePhoneCallReadScope,
} from '../../../../lib/callReadScope'

export const metadata = {
  DELETE: { requireAuth: true, requireFeatures: ['phone_calls.manage', 'phone_calls.transcript.view'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })

export async function DELETE(
  request: Request,
  context: { params?: Promise<Record<string, unknown>> | Record<string, unknown> },
) {
  const readScope = await resolvePhoneCallReadScope(request)
  if (readScope instanceof NextResponse) return readScope

  const parsedParams = paramsSchema.safeParse(await Promise.resolve(context?.params))
  if (!parsedParams.success) return callNotFoundResponse()

  try {
    const call = await findReadablePhoneCall(readScope, parsedParams.data.id)
    if (!call) return callNotFoundResponse()

    const { container } = readScope
    const narrowed = buildNarrowedCallScope(readScope, call)
    const input: EraseTranscriptsInput = {
      phoneCallId: call.id,
      tenantId: call.tenantId,
      organizationId: call.organizationId,
    }

    const guardResult = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        tenantId: call.tenantId,
        organizationId: call.organizationId,
        userId: narrowed.scopedAuth.sub,
        organizationScope: narrowed.organizationScope,
      },
      input: {
        resourceKind: PHONE_CALL_RESOURCE_KIND,
        resourceId: call.id,
        operation: 'update',
        mutationPayload: { phoneCallId: call.id },
      },
    })
    if (!guardResult.ok) return guardResult.response

    const ctx: CommandRuntimeContext = {
      container,
      auth: narrowed.scopedAuth,
      organizationScope: narrowed.organizationScope,
      selectedOrganizationId: narrowed.selectedOrganizationId,
      organizationIds: narrowed.organizationIds,
      request,
    }
    const commandBus = container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<EraseTranscriptsInput, EraseTranscriptsResult>(
      'phone_calls.transcript.erase',
      { input, ctx },
    )
    await guardResult.runAfterSuccess(call.id)
    return NextResponse.json({ ok: true, phoneCallId: result.phoneCallId, versionCount: result.versionCount })
  } catch (err) {
    if (isCrudHttpError(err)) {
      const { translate } = await resolveTranslations()
      return buildCrudErrorResponse(err, translate)
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw err
  }
}

const eraseResponseSchema = z.object({
  ok: z.literal(true),
  phoneCallId: z.string().uuid(),
  versionCount: z.number().int(),
})

const errorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'PhoneCalls',
  summary: 'Erase phone call transcripts',
  pathParams: paramsSchema,
  methods: {
    DELETE: {
      summary: 'Erase every transcript version of a call',
      description:
        'Hard-deletes every transcript version of the call and clears its active transcript. Not undoable. Requires phone_calls.manage and phone_calls.transcript.view.',
      responses: [{ status: 200, description: 'Transcripts erased', schema: eraseResponseSchema }],
      errors: [
        { status: 400, description: 'Organization scope required', schema: errorSchema },
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Missing phone_calls.manage or phone_calls.transcript.view, or unauthorized organization scope', schema: errorSchema },
        { status: 404, description: 'Call not found in the caller organization', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}
