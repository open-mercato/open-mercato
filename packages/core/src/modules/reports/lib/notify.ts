import { createLogger } from '@open-mercato/shared/lib/logger'
import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'
import { resolveNotificationService } from '../../notifications/lib/notificationService'
import { buildNotificationFromType } from '../../notifications/lib/notificationBuilder'
import { notificationTypes } from '../notifications'

const logger = createLogger('reports').child({ component: 'notify' })

type Resolver = { resolve: <T = unknown>(name: string) => T }

export type ReportsNotificationInput = {
  recipientUserId: string
  bodyVariables?: Record<string, string>
  sourceEntityType: string
  sourceEntityId: string
  linkHref?: string
  groupKey?: string
}

/**
 * A notification given its own `linkHref` (e.g. the result of one background
 * run) gets it on the actions that would otherwise open the type's generic link
 * too, so "View report" and the click on the notification land on the same page.
 */
export function withSpecificActionLink(typeDef: NotificationTypeDefinition, linkHref: string | undefined): NotificationTypeDefinition {
  if (!linkHref || !typeDef.linkHref) return typeDef
  return {
    ...typeDef,
    actions: typeDef.actions.map((action) => (action.href === typeDef.linkHref && !action.commandId ? { ...action, href: linkHref } : action)),
  }
}

/**
 * Emit an in-app notification of one of this module's declared types.
 * Never throws: a notification failure must not fail the run that caused it.
 */
export async function notifyReportsUser(
  container: Resolver,
  type: string,
  input: ReportsNotificationInput,
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  const declared = notificationTypes.find((entry) => entry.type === type)
  if (!declared) return
  const typeDef = withSpecificActionLink(declared, input.linkHref)
  try {
    const service = resolveNotificationService(container)
    await service.create(
      buildNotificationFromType(typeDef, {
        recipientUserId: input.recipientUserId,
        bodyVariables: input.bodyVariables,
        titleVariables: input.bodyVariables,
        sourceEntityType: input.sourceEntityType,
        sourceEntityId: input.sourceEntityId,
        // The type's default link may name `{sourceEntityId}`; the builder does not fill it in.
        linkHref: input.linkHref ?? typeDef.linkHref?.replace('{sourceEntityId}', encodeURIComponent(input.sourceEntityId)),
        groupKey: input.groupKey,
      }),
      scope,
    )
  } catch (err) {
    logger.warn('Failed to emit reports notification', { type, err })
  }
}

/** Report page opening a finished async execution's result. */
export function executionResultHref(reportId: string, executionId: string): string {
  return `/backend/reports/${encodeURIComponent(reportId)}?execution=${encodeURIComponent(executionId)}`
}

export function executionDownloadHref(executionId: string, format = 'csv'): string {
  return `/api/reports/executions/${encodeURIComponent(executionId)}/download?format=${encodeURIComponent(format)}`
}
