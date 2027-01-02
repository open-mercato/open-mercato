import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  customSendSchema,
  customSendResponseSchema,
  CUSTOM_SEND_NO_DEVICES_WARNING,
  CUSTOM_SEND_PARTIAL_WARNING,
  CUSTOM_SEND_QUEUE_ERROR,
  type CustomSendResponse,
} from '../../data/validators'
import type { PushNotificationService } from '../../lib/send-custom-push'
import {
  buildCrudErrorResponse,
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
} from '../../lib/authorizedOrgScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const logger = createLogger('push_notifications')

const RESOURCE_KIND = 'push_notifications.push_notification_delivery'

const errorResponseSchema = z.object({ error: z.string(), code: z.string().optional() })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['push_notifications.send_custom'] },
}

export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      return NextResponse.json(
        { error: translate('push_notifications.errors.unauthorized', 'Unauthorized') },
        { status: 401 },
      )
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const resolved = await resolveAuthorizedSingleOrgScope({
      container,
      scope,
      auth,
      request: req,
      translate,
    })

    const body = customSendSchema.parse(await readJsonSafe(req, {}))

    // Custom write route → wire the mutation-guard registry (AGENTS → API Routes). The send creates
    // append-only delivery rows; map it to a `create` on the delivery resource keyed by recipient.
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        tenantId: resolved.tenantId,
        organizationId: resolved.organizationId,
        organizationScope: resolved.organizationScope,
        userId: resolved.scopedAuth.sub,
      },
      input: {
        resourceKind: RESOURCE_KIND,
        resourceId: body.recipientUserId,
        operation: 'create',
        mutationPayload: body,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    const service = container.resolve('pushNotificationService') as PushNotificationService
    const result = await service.sendCustomPush({
      resolve: (<T = unknown,>(name: string): T => container.resolve(name) as T),
      tenantId: resolved.tenantId,
      userId: body.recipientUserId,
      organizationId: resolved.organizationId,
      deviceId: body.deviceId,
      title: body.title,
      body: body.body ?? null,
      data: body.data,
      pushOptions: body.pushOptions,
      silent: body.silent ?? false,
    })

    await guardResult.runAfterSuccess()

    const { enqueued, failed = 0, matched = enqueued + failed } = result
    const responseBody: CustomSendResponse = { matched, enqueued, failed }
    if (failed > 0 && enqueued === 0) {
      responseBody.error = CUSTOM_SEND_QUEUE_ERROR
      responseBody.message = translate('push_notifications.errors.enqueue_failed', 'Could not queue the push for any matching device.')
    } else if (failed > 0) {
      responseBody.warning = CUSTOM_SEND_PARTIAL_WARNING
      responseBody.message = translate(
        'push_notifications.warnings.partial_enqueue_failure',
        'Queued the push for {enqueued} of {matched} devices. Check the delivery log before retrying.',
        { enqueued, matched },
      )
    } else if (matched === 0) {
      responseBody.warning = CUSTOM_SEND_NO_DEVICES_WARNING
      responseBody.message = translate(
        'push_notifications.warnings.no_matching_devices_in_scope',
        'No push-capable devices matched this recipient in the selected scope, so nothing was sent.',
      )
    }
    return NextResponse.json(responseBody, { status: enqueued === 0 ? 200 : 201 })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err, translate)
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: translate('push_notifications.errors.invalid_payload', 'Invalid request'), details: err.flatten() },
        { status: 400 },
      )
    }
    logger.error('push_notifications.custom-send.POST failed', { err })
    return NextResponse.json(
      { error: translate('push_notifications.errors.send_failed', 'Failed to send push notification') },
      { status: 500 },
    )
  }
}

export const openApi = {
  POST: {
    summary: 'Send a custom push notification',
    description:
      "Admin-only: deliver a one-off, free-text visible push to all of a single user's push-capable devices. No in-app notification or email is created.",
    tags: ['PushNotifications'],
    requestBody: { schema: customSendSchema },
    responses: {
      200: {
        description:
          'Zero jobs queued. A warning identifies no matching devices. An error identifies failed queue admission for every matching device.',
        content: { 'application/json': { schema: customSendResponseSchema } },
      },
      201: {
        description: 'At least one device job was queued. Partial queue failures include a warning and failed count.',
        content: { 'application/json': { schema: customSendResponseSchema } },
      },
      400: {
        description: 'Invalid request or organization scope required',
        content: { 'application/json': { schema: errorResponseSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: errorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: errorResponseSchema } },
      },
      422: {
        description: 'Selected organization is no longer available',
        content: { 'application/json': { schema: errorResponseSchema } },
      },
    },
  },
}
