import type { MessageObjectTypeDefinition } from '@open-mercato/shared/modules/messages/types'
import clientMessageObjectTypes from './message-objects.client'

<<<<<<< HEAD
export const messageObjectTypes: MessageObjectTypeDefinition[] = [
  {
    module: 'staff',
    entityType: 'leave_request',
    messageTypes: ['default', 'messages.defaultWithObjects', 'staff.leave_request_approval', 'staff.leave_request_status'],
    entityId: 'staff:staff_leave_request',
    optionLabelField: 'id',
    optionSubtitleField: 'status',
    labelKey: 'staff.leaveRequests.page.title',
    icon: 'calendar-clock',
    PreviewComponent: LeaveRequestPreview,
    DetailComponent: LeaveRequestDetail,
    actions: [
      {
        id: 'approve',
        labelKey: 'staff.notifications.leaveRequest.actions.approve',
        variant: 'default',
        commandId: 'staff.leave-requests.accept',
        icon: 'check',
      },
      {
        id: 'reject',
        labelKey: 'staff.notifications.leaveRequest.actions.reject',
        variant: 'destructive',
        commandId: 'staff.leave-requests.reject',
        icon: 'x',
      },
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/staff/leave-requests/{entityId}',
        icon: 'external-link',
        isTerminal: false,
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return {
          title: 'Leave request',
          subtitle: entityId,
        }
      }
      const { loadLeaveRequestPreview } = await import('./lib/messageObjectPreviews')
      return loadLeaveRequestPreview(entityId, ctx)
    },
  },
  {
    module: 'staff',
    entityType: 'team',
    messageTypes: ['default', 'messages.defaultWithObjects'],
    entityId: 'staff:staff_team',
    optionLabelField: 'name',
    optionSubtitleField: 'description',
    labelKey: 'staff.teams.page.title',
    icon: 'users',
    PreviewComponent: MessageObjectPreview,
    DetailComponent: MessageObjectDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/staff/teams/{entityId}/edit',
        icon: 'external-link',
        isTerminal: false,
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return {
          title: 'Team',
          subtitle: entityId,
        }
      }
      const { loadTeamPreview } = await import('./lib/messageObjectPreviews')
      return loadTeamPreview(entityId, ctx)
    },
  },
  {
    module: 'staff',
    entityType: 'team_member',
    messageTypes: ['default', 'messages.defaultWithObjects'],
    entityId: 'staff:staff_team_member',
    optionLabelField: 'displayName',
    optionSubtitleField: 'email',
    labelKey: 'staff.teamMembers.page.title',
    icon: 'user-round',
    PreviewComponent: MessageObjectPreview,
    DetailComponent: MessageObjectDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/staff/team-members/{entityId}',
        icon: 'external-link',
        isTerminal: false,
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return {
          title: 'Team member',
          subtitle: entityId,
        }
      }
      const { loadTeamMemberPreview } = await import('./lib/messageObjectPreviews')
      return loadTeamMemberPreview(entityId, ctx)
    },
  },
  {
    module: 'staff',
    entityType: 'team_role',
    messageTypes: ['default', 'messages.defaultWithObjects'],
    entityId: 'staff:staff_team_role',
    optionLabelField: 'name',
    optionSubtitleField: 'description',
    labelKey: 'staff.messageObjects.teamRole.title',
    icon: 'shield',
    PreviewComponent: MessageObjectPreview,
    DetailComponent: MessageObjectDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/staff/team-roles/{entityId}/edit',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return { title: 'Team role', subtitle: entityId }
      }
      const { loadStaffTeamRolePreview } = await import('./lib/messageObjectPreviews')
      return loadStaffTeamRolePreview(entityId, ctx)
    },
  },
  {
    module: 'staff',
    entityType: 'my_availability',
    messageTypes: ['default', 'messages.defaultWithObjects'],
    entityId: 'planner:planner_availability_rule_set',
    optionLabelField: 'name',
    optionSubtitleField: 'description',
    labelKey: 'staff.messageObjects.myAvailability.title',
    icon: 'calendar-clock',
    PreviewComponent: MessageObjectPreview,
    DetailComponent: MessageObjectDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/staff/my-availability',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return { title: 'My availability', subtitle: entityId }
      }
      const { loadStaffAvailabilityPreview } = await import('./lib/messageObjectPreviews')
      return loadStaffAvailabilityPreview(entityId, ctx)
    },
  },
]
=======
type PreviewLoader = NonNullable<MessageObjectTypeDefinition['loadPreview']>
type AuthorizedPreviewLoader = NonNullable<MessageObjectTypeDefinition['loadAuthorizedPreview']>

const previewLoaders: Record<string, PreviewLoader | undefined> = {
  leave_request: async (entityId, ctx) => {
    const { loadLeaveRequestPreview } = await import('./lib/messageObjectPreviews')
    return loadLeaveRequestPreview(entityId, ctx)
  },
  team: async (entityId, ctx) => {
    const { loadTeamPreview } = await import('./lib/messageObjectPreviews')
    return loadTeamPreview(entityId, ctx)
  },
  team_member: async (entityId, ctx) => {
    const { loadTeamMemberPreview } = await import('./lib/messageObjectPreviews')
    return loadTeamMemberPreview(entityId, ctx)
  },
  team_role: async (entityId, ctx) => {
    const { loadStaffTeamRolePreview } = await import('./lib/messageObjectPreviews')
    return loadStaffTeamRolePreview(entityId, ctx)
  },
  my_availability: async (entityId, ctx) => {
    const { loadStaffAvailabilityPreview } = await import('./lib/messageObjectPreviews')
    return loadStaffAvailabilityPreview(entityId, ctx)
  },
}

const authorizedPreviewLoaders: Record<string, AuthorizedPreviewLoader | undefined> = {
  leave_request: async (entityId, ctx) => {
    if (typeof window !== 'undefined') return null
    const { loadAuthorizedLeaveRequestPreview } = await import('./lib/messageObjectPreviews')
    return loadAuthorizedLeaveRequestPreview(entityId, ctx)
  },
}

export const messageObjectTypes: MessageObjectTypeDefinition[] = clientMessageObjectTypes.map((type) => {
  const loadServerPreview = previewLoaders[type.entityType]
  const loadAuthorizedPreview = authorizedPreviewLoaders[type.entityType]
  if (!loadServerPreview && !loadAuthorizedPreview) return type
  return {
    ...type,
    ...(loadAuthorizedPreview ? { loadAuthorizedPreview } : {}),
    ...(loadServerPreview
      ? {
          loadPreview: (entityId, ctx) => {
            if (typeof window !== 'undefined' && type.loadPreview) return type.loadPreview(entityId, ctx)
            return loadServerPreview(entityId, ctx)
          },
        }
      : {}),
  }
})
>>>>>>> cd1839689d (fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes (#12773))

export default messageObjectTypes
