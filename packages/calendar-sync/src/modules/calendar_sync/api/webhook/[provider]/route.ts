import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { handleCalendarWebhookRequest } from '../../../lib/webhook-handler'

export const metadata = {
  POST: { requireAuth: false },
}

const paramsSchema = z.object({
  provider: z.string().min(1).max(64),
})

export async function POST(
  req: Request,
  context: { params: Promise<{ provider: string }> | { provider: string } },
) {
  const resolved = await Promise.resolve(context.params)
  const parsed = paramsSchema.safeParse(resolved)
  if (!parsed.success) {
    return new Response(JSON.stringify({ error: (await resolveTranslations()).t('calendar_sync.errors.provider') }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  return handleCalendarWebhookRequest(req, parsed.data.provider, { em })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Calendar Sync',
  summary: 'Receive external calendar provider push notifications',
  methods: {
    POST: {
      summary: 'Process a calendar provider webhook push notification',
      pathParams: paramsSchema,
      responses: [
        { status: 200, description: 'Sync or ignored notification acknowledged' },
        { status: 202, description: 'Change notification accepted (uniform response)' },
        { status: 400, description: 'Malformed provider notification' },
        { status: 404, description: 'Unknown provider or provider does not support push' },
        { status: 413, description: 'Webhook payload exceeded size limit' },
      ],
    },
  },
}
