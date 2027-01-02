import { z } from 'zod'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  MESSAGES_COMPOSE_SENDER_OPTIONS_PROVIDER,
  type ComposeSenderOptionsProvider,
} from '../../lib/composeSenderOptions'
import { resolveMessageContext } from '../../lib/routeHelpers'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['messages.compose'] },
}

const senderOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().nullable().optional(),
  isDefault: z.boolean().optional(),
  supportsAttachments: z.boolean().optional(),
})

const senderOptionsResponseSchema = z.object({
  items: z.array(senderOptionSchema),
})

export async function GET(req: Request) {
  const { ctx, scope } = await resolveMessageContext(req)
  if (!scope.userId || !scope.tenantId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let organizationId: string | null = scope.organizationId
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container: ctx.container,
      auth: ctx.auth,
      request: req,
      allowAllOrganizations: true,
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return Response.json(error.body, { status: error.status, headers: error.headers })
    }
    reportTelemetryError(error, {
      module: 'messages',
      code: 'messages.sender_options_org_scope_failed',
      attributes: {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId ?? undefined,
      },
    })
    return Response.json({ error: 'Failed to resolve organization scope' }, { status: 500 })
  }

  const provider = tryResolve<ComposeSenderOptionsProvider>(
    ctx.container,
    MESSAGES_COMPOSE_SENDER_OPTIONS_PROVIDER,
  )
  if (typeof provider !== 'function') {
    return Response.json({ items: [] })
  }

  try {
    const items = await provider({
      tenantId: scope.tenantId,
      organizationId,
      userId: scope.userId,
    })
    return Response.json({ items: Array.isArray(items) ? items : [] })
  } catch (error) {
    reportTelemetryError(error, {
      module: 'messages',
      code: 'messages.sender_options_provider_failed',
      attributes: {
        tenantId: scope.tenantId,
        organizationId: organizationId ?? undefined,
      },
    })
    return Response.json({ error: 'Failed to load sender options' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Messages',
  methods: {
    GET: {
      summary: 'List optional external mailbox sender options for the current user',
      responses: [
        { status: 200, description: 'Available compose sender options', schema: senderOptionsResponseSchema },
      ],
    },
  },
}
