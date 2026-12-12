import { z } from 'zod'

export const TEAMS_USER_LINK_STATUSES = ['pending', 'active', 'blocked', 'uninstalled'] as const
export const TEAMS_DELIVERY_STATUSES = ['pending', 'sending', 'sent', 'failed', 'expired', 'skipped'] as const

export const teamsUserLinkStatusSchema = z.enum(TEAMS_USER_LINK_STATUSES)
export const teamsDeliveryStatusSchema = z.enum(TEAMS_DELIVERY_STATUSES)

export const teamsUserLinkSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  userId: z.string().uuid().nullable(),
  status: teamsUserLinkStatusSchema,
  teamsTenantId: z.string().min(1),
  aadObjectId: z.string().min(1),
  teamsUserId: z.string().min(1),
  conversationId: z.string().min(1),
  serviceUrl: z.string().url(),
  displayName: z.string().nullable(),
  linkedAt: z.string().datetime().nullable(),
  updatedAt: z.string().datetime(),
})
export type TeamsUserLinkDto = z.infer<typeof teamsUserLinkSchema>

export const teamsNotificationDeliverySchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  notificationId: z.string().uuid(),
  notificationTypeId: z.string().min(1),
  userId: z.string().uuid(),
  linkId: z.string().uuid(),
  status: teamsDeliveryStatusSchema,
  attempts: z.number().int().min(0),
  lastError: z.string().nullable(),
  nextRetryAt: z.string().datetime().nullable(),
  sentAt: z.string().datetime().nullable(),
  activityId: z.string().nullable(),
})
export type TeamsNotificationDeliveryDto = z.infer<typeof teamsNotificationDeliverySchema>
