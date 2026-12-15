import { z } from 'zod'
import { makeClientConfigHealthCheck } from '@open-mercato/core/modules/communication_channels/lib/provider-health'

const googleCalendarOptionalClientConfigSchema = z
  .object({
    clientId: z.string().optional(),
    clientSecret: z.string().optional(),
  })
  .passthrough()

export const channelGoogleCalendarHealthCheck = makeClientConfigHealthCheck({
  schema: googleCalendarOptionalClientConfigSchema,
  providerLabel: 'Google Calendar',
  requireOAuthStateSecret: true,
})
