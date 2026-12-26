import { z } from 'zod'

const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

export const calendarConnectionUpdateSchema = z.object({
  id: z.string().uuid(),
  shareEventDetails: z.boolean().optional(),
  importInteractionType: z.string().trim().min(1).max(100).optional(),
  pushDefaultEnabled: z.boolean().optional(),
  notifyAttendeesDefault: z.boolean().optional(),
}).strict()

export type CalendarConnectionUpdateInput = z.infer<typeof calendarConnectionUpdateSchema>

export const calendarConnectionRunSchema = z.object({
  id: z.string().uuid(),
  mode: z.enum(['incremental', 'full']),
}).strict()

export type CalendarConnectionRunInput = z.infer<typeof calendarConnectionRunSchema>

export const calendarSetupRetrySchema = z.object({
  channelId: z.string().uuid(),
}).strict()

export type CalendarSetupRetryInput = z.infer<typeof calendarSetupRetrySchema>

export const calendarSyncSettingsUpdateSchema = z.object({
  autoCreateEnabled: z.boolean(),
  autoCreateExcludedDomains: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(DOMAIN_PATTERN, 'calendar_sync.settings.errors.invalidDomain'),
    )
    .max(50)
    .transform((domains) => Array.from(new Set(domains))),
  autoCreateMaxAttendees: z.number().int().min(1).max(100),
}).strict()

export type CalendarSyncSettingsUpdateInput = z.infer<typeof calendarSyncSettingsUpdateSchema>

export const calendarExternalEventPromoteSchema = z.object({
  externalEventId: z.string().uuid(),
  entityId: z.string().uuid().optional(),
  confirmSharePrivate: z.boolean().optional(),
}).strict()

export type CalendarExternalEventPromoteInput = z.infer<typeof calendarExternalEventPromoteSchema>

export const calendarEventLinkUpdateSchema = z.object({
  interactionId: z.string().uuid(),
  connectionId: z.string().uuid(),
  pushEnabled: z.boolean(),
  conferenceRequested: z.boolean().optional(),
  notifyAttendees: z.boolean().optional(),
}).strict()

export type CalendarEventLinkUpdateInput = z.infer<typeof calendarEventLinkUpdateSchema>

export const calendarEventsQuerySchema = z.object({
  from: z.coerce.date(),
  to: z.coerce.date(),
  ownerUserId: z.string().uuid().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
}).refine((value) => value.from < value.to, {
  path: ['to'],
  message: 'calendar_sync.errors.invalidRange',
})

export const calendarSetupsQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

export const calendarScheduleSchema = z.object({
  _jobOrigin: z.literal('scheduler'),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
}).transform(({ tenantId, organizationId }) => ({ tenantId, organizationId }))
