import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readElevenLabsCredentials, saveCredentialField, writeRuntimeState } from '../../../lib/credentials'
import { generateToolSecret } from '../../../lib/route-keys'
import { handleElevenLabsRouteError, resolveElevenLabsRouteContext } from '../../../lib/route-context'
import { ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['elevenlabs.bindings.manage', 'integrations.credentials.manage'] },
}

/**
 * Generates (or rotates) the tool secret. The previous secret stays accepted for 24h so calls in
 * flight keep working until bindings are re-provisioned. The secret is never returned.
 */
export async function POST(req: Request) {
  const gate = await resolveElevenLabsRouteContext(req, { requireIntegrationEnabled: false })
  if (!gate.ok) return gate.response
  const { ctx } = gate
  const guarded = await runRouteMutationGuards({
    container: ctx.container,
    req,
    auth: { userId: ctx.auth.sub, tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId },
    input: { resourceKind: 'elevenlabs.credentials', operation: 'update', mutationPayload: { field: 'toolSecret' } },
  })
  if (!guarded.ok) return guarded.response
  try {
    const current = await readElevenLabsCredentials(ctx.credentialsService, ctx.scope)
    const rotated = Boolean(current.toolSecret)
    if (current.toolSecret) {
      await writeRuntimeState(ctx.credentialsService, ctx.scope, {
        toolSecretPrevious: current.toolSecret,
        toolSecretRotatedAt: new Date().toISOString(),
      })
    }
    await saveCredentialField(ctx.credentialsService, ctx.scope, 'toolSecret', generateToolSecret())
    await guarded.runAfterSuccess?.('toolSecret')
    return NextResponse.json({ ok: true, rotated })
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'tool_secret_generate')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Generate the ElevenLabs tool secret',
  methods: {
    POST: {
      summary: 'Generate or rotate the shared secret provisioned tools send to Open Mercato',
      description: 'Re-provision bindings afterwards; the previous secret is accepted for 24 hours.',
      responses: [{ status: 200, description: 'Secret stored', schema: z.object({ ok: z.literal(true), rotated: z.boolean() }) }],
      errors: elevenLabsErrors,
    },
  },
}
