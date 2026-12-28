import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { buildPostCallWebhookPath, ELEVENLABS_INTEGRATION_ID } from '../../lib/constants'
import { credentialRouteKeyFor, readElevenLabsCredentials, readRuntimeState } from '../../lib/credentials'
import { resolvePublicBaseUrl } from '../../lib/preset'
import { areExternalWritesEnabled } from '../../lib/tool-candidates'
import { handleElevenLabsRouteError, resolveElevenLabsRouteContext } from '../../lib/route-context'
import { ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['elevenlabs.view'] },
}

const statusSchema = z.object({
  ok: z.literal(true),
  integrationEnabled: z.boolean(),
  apiKeyConfigured: z.boolean(),
  region: z.string(),
  toolSecretConfigured: z.boolean(),
  postCallWebhookSecretConfigured: z.boolean(),
  postCallWebhookManagedByOm: z.boolean(),
  publicBaseUrl: z.string().nullable(),
  postCallWebhookUrl: z.string().nullable(),
  writesEnabled: z.boolean(),
})

/** Configuration status for the Agents tab. Reports presence of secrets only, never their values. */
export async function GET(req: Request) {
  const gate = await resolveElevenLabsRouteContext(req, { requireIntegrationEnabled: false })
  if (!gate.ok) return gate.response
  const { ctx } = gate
  try {
    const stateService = ctx.container.resolve('integrationStateService') as {
      isEnabled: (integrationId: string, scope: typeof ctx.scope) => Promise<boolean>
    }
    const [credentials, runtime, integrationEnabled, writesEnabled] = await Promise.all([
      readElevenLabsCredentials(ctx.credentialsService, ctx.scope),
      readRuntimeState(ctx.credentialsService, ctx.scope),
      stateService.isEnabled(ELEVENLABS_INTEGRATION_ID, ctx.scope),
      areExternalWritesEnabled({
        container: ctx.container,
        tenantId: ctx.scope.tenantId,
        organizationId: ctx.scope.organizationId,
      }),
    ])
    const publicBaseUrl = resolvePublicBaseUrl()
    const routeKey = credentialRouteKeyFor(credentials)
    return NextResponse.json({
      ok: true,
      integrationEnabled,
      apiKeyConfigured: Boolean(credentials.apiKey),
      region: credentials.region,
      toolSecretConfigured: Boolean(credentials.toolSecret),
      postCallWebhookSecretConfigured: Boolean(credentials.postCallWebhookSecret),
      postCallWebhookManagedByOm: Boolean(runtime.postCallWebhookId),
      publicBaseUrl,
      postCallWebhookUrl: publicBaseUrl && routeKey ? `${publicBaseUrl}${buildPostCallWebhookPath(routeKey)}` : null,
      writesEnabled,
    })
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'status')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'ElevenLabs configuration status',
  methods: {
    GET: {
      summary: 'Which credentials are configured and where ElevenLabs should call back',
      responses: [{ status: 200, description: 'Status', schema: statusSchema }],
      errors: elevenLabsErrors,
    },
  },
}
