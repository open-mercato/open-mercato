import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'
import type { EntityManager } from '@mikro-orm/postgresql'
import { gateTaskAction } from './lib/task-visibility-request'
import { buildTaskQuickCompleteAction, TASK_COMPLETE_REQUIRED_FEATURE } from './lib/task-quick-action'

const taskDeepLink = '/backend/tasks/{sourceEntityId}'

const viewTaskAction = {
  id: 'view',
  labelKey: 'common.view',
  variant: 'outline' as const,
  href: taskDeepLink,
  icon: 'external-link',
}

export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: 'workflows.task.assigned',
    // Ships without push — operators re-enable it per type from the Notification Delivery settings.
    channels: ['in_app', 'email'],
    module: 'workflows',
    titleKey: 'workflows.notifications.task.assigned.title',
    bodyKey: 'workflows.notifications.task.assigned.body',
    icon: 'clipboard-list',
    severity: 'info',
    actions: [viewTaskAction],
    optionalActions: [
      {
        ...buildTaskQuickCompleteAction(),
        requiredFeatures: [TASK_COMPLETE_REQUIRED_FEATURE],
        mutationGuard: {
          resourceKind: 'workflows.user_task',
          async authorize(taskId, { auth, container, selectedOrganizationId }) {
            if (!auth?.tenantId || !selectedOrganizationId) return false
            const gate = await gateTaskAction({
              container,
              em: container.resolve<EntityManager>('em'),
              auth: { userId: auth.sub, tenantId: auth.tenantId, roleNames: auth.roles ?? [] },
              taskId,
              organizationId: selectedOrganizationId,
              requireOwnership: true,
            })
            return gate.allowed
          },
        },
      },
    ],
    linkHref: taskDeepLink,
    expiresAfterHours: 168, // 7 days
  },
  {
    type: 'workflows.task.reminder_due',
    // Same delivery as `workflows.task.assigned`: an SLA reminder or breach is
    // about the task the operator already gets assignment mail for.
    channels: ['in_app', 'email'],
    module: 'workflows',
    titleKey: 'workflows.notifications.task.reminderDue.title',
    bodyKey: 'workflows.notifications.task.reminderDue.body',
    icon: 'alarm-clock',
    severity: 'warning',
    actions: [viewTaskAction],
    linkHref: taskDeepLink,
    expiresAfterHours: 168,
  },
  {
    type: 'workflows.task.deadline_breached',
    // Same delivery as `workflows.task.assigned`: an SLA reminder or breach is
    // about the task the operator already gets assignment mail for.
    channels: ['in_app', 'email'],
    module: 'workflows',
    titleKey: 'workflows.notifications.task.deadlineBreached.title',
    bodyKey: 'workflows.notifications.task.deadlineBreached.body',
    icon: 'alert-triangle',
    severity: 'error',
    actions: [viewTaskAction],
    linkHref: taskDeepLink,
    expiresAfterHours: 168,
  },
]

export default notificationTypes
