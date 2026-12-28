import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { buildPostCallWebhookPath } from '../../../lib/constants'
import {
  credentialRouteKeyFor,
  readElevenLabsCredentials,
  readRuntimeState,
  saveCredentialField,
  writeRuntimeState,
} from '../../../lib/credentials'
import { resolvePublicBaseUrl } from '../../../lib/preset'
import { registerPostCallRouteKeys, syncPostCallRouteKeys } from '../../../lib/postCall/route-key-registry'
import { handleElevenLabsRouteError, jsonError, resolveElevenLabsRouteContext } from '../../../lib/route-context'
import { ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['elevenlabs.bindings.manage', 'integrations.credentials.manage'] },
}

/**
 * Registers the workspace post-call webhook (HMAC) and stores the secret ElevenLabs returns once.
 * Idempotent: an OM-managed webhook is reused. Attaching it to agents happens on provisioning.
 */
export async function POST(req: Request) {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const { ctx } = gate
  const guarded = await runRouteMutationGuards({
    container: ctx.container,
    req,
    auth: { userId: ctx.auth.sub, tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId },
    input: { resourceKind: 'elevenlabs.credentials', operation: 'update', mutationPayload: { field: 'postCallWebhookSecret' } },
  })
  if (!guarded.ok) return guarded.response
  try {
    const runtime = await readRuntimeState(ctx.credentialsService, ctx.scope)
    if (runtime.postCallWebhookId) {
      await syncPostCallRouteKeys(ctx.em, ctx.credentialsService, ctx.scope)
      return NextResponse.json({ ok: true, created: false })
    }
    const publicBaseUrl = resolvePublicBaseUrl()
    if (!publicBaseUrl) {
      return jsonError(409, 'public_url_missing', ctx.translate('elevenlabs.errors.publicUrlMissing', 'Set OM_ELEVENLABS_PUBLIC_BASE_URL (or APP_URL) so ElevenLabs can reach Open Mercato.'))
    }
    const credentials = await readElevenLabsCredentials(ctx.credentialsService, ctx.scope)
    const routeKey = credentialRouteKeyFor(credentials)
    if (!routeKey) {
      return jsonError(409, 'not_configured', ctx.translate('elevenlabs.errors.notConfigured', 'Add the ElevenLabs API key in the Credentials tab first.'))
    }
    await registerPostCallRouteKeys(ctx.em, [routeKey], ctx.scope)
    const client = await ctx.clientFactory(ctx.scope)
    const created = await client.createWorkspaceWebhook({
      name: 'Open Mercato post-call',
      webhookUrl: `${publicBaseUrl}${buildPostCallWebhookPath(routeKey)}`,
    })
    if (credentials.postCallWebhookSecret) {
      await writeRuntimeState(ctx.credentialsService, ctx.scope, {
        postCallWebhookSecretPrevious: credentials.postCallWebhookSecret,
        postCallWebhookSecretRotatedAt: new Date().toISOString(),
      })
    }
    await saveCredentialField(ctx.credentialsService, ctx.scope, 'postCallWebhookSecret', created.webhookSecret)
    await writeRuntimeState(ctx.credentialsService, ctx.scope, { postCallWebhookId: created.webhookId, postCallWebhookRouteKey: routeKey })
    await guarded.runAfterSuccess?.(created.webhookId)
    return NextResponse.json({ ok: true, created: true })
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'post_call_webhook_create')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Create the ElevenLabs post-call webhook',
  methods: {
    POST: {
      summary: 'Register the workspace post-call webhook and store its HMAC secret',
      responses: [{ status: 200, description: 'Webhook ready', schema: z.object({ ok: z.literal(true), created: z.boolean() }) }],
      errors: elevenLabsErrors,
    },
  },
}
