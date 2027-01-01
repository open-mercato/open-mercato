import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { assertExplicitBodyScopeMatches } from '../../../../lib/authorizedOrgScope'
import { handleElevenLabsRouteError, jsonError, readRouteParam, resolveElevenLabsRouteContext, runGuardedBindingCommand, type RouteParams } from '../../../../lib/route-context'
import type { ProvisionResult } from '../../../../commands/provisioning'
import { ELEVENLABS_OPENAPI_TAG, elevenLabsErrors, provisioningDiffSchema } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['elevenlabs.bindings.manage'] },
}

const bodySchema = z.object({ dryRun: z.boolean().optional() })

export async function POST(req: Request, routeCtx: RouteParams) {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const id = await readRouteParam(routeCtx, 'id')
  if (!id || !z.uuid().safeParse(id).success) {
    return jsonError(400, 'invalid_id', gate.ctx.translate('elevenlabs.errors.invalidId', 'Invalid binding id.'))
  }
  const rawBody = (await readJsonSafe(req, {})) ?? {}
  try {
    assertExplicitBodyScopeMatches(rawBody, gate.ctx.scope, gate.ctx.translate)
  } catch (error) {
    return handleElevenLabsRouteError(error, gate.ctx.translate, 'provision')
  }
  const body = bodySchema.safeParse(rawBody)
  if (!body.success) {
    return jsonError(400, 'invalid_payload', gate.ctx.translate('elevenlabs.errors.invalidPayload', 'Invalid request payload.'))
  }
  const outcome = await runGuardedBindingCommand<{ id: string; dryRun?: boolean }, ProvisionResult>({
    ctx: gate.ctx,
    req,
    commandId: 'elevenlabs.binding.provision_tools',
    input: { id, dryRun: body.data.dryRun === true },
    operation: body.data.dryRun ? 'provision_preview' : 'provision',
  })
  if (!outcome.ok) return outcome.response
  return NextResponse.json({ ok: true, ...outcome.result })
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Provision Open Mercato tools on the bound ElevenLabs agent',
  methods: {
    POST: {
      summary: 'Create/update webhook tools, require auth, disable caller overrides and attach the post-call webhook',
      description: 'With `dryRun: true` returns the diff without changing ElevenLabs. Blocked plans answer 400 `provisioning_blocked` with the diff. Send `x-om-ext-optimistic-lock-expected-updated-at` with the binding `updatedAt`; a stale value answers 409 `optimistic_lock_conflict`. A run already holding the binding answers 409 `provisioning_in_progress`. `failedRemovals` lists tool ids whose deletion is still pending (retried on the next run).',
      requestBody: { schema: bodySchema },
      responses: [
        {
          status: 200,
          description: 'Diff (dry run) or provisioning result',
          schema: z.object({
            ok: z.literal(true),
            bindingId: z.uuid(),
            dryRun: z.boolean(),
            diff: provisioningDiffSchema,
            provisionedTools: z.record(z.string(), z.string()),
            failedRemovals: z.array(z.string()),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Provisioning blocked (missing tool secret, public URL or unavailable tool)', schema: z.object({ error: z.string(), code: z.string(), diff: provisioningDiffSchema.optional() }) },
        ...elevenLabsErrors,
      ],
    },
  },
}
