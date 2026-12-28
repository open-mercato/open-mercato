import { z } from 'zod'

export const resendCredentialsSchema = z.object({
  apiKey: z.string().min(1),
  fromAddress: z.string().email(),
  /**
   * Signing secret (`whsec_...`) of the Resend webhook that reports delivery status. Optional: without
   * it the channel sends mail as before and delivery webhooks for it are rejected.
   */
  webhookSecret: z.string().optional(),
})

export type ResendCredentials = z.infer<typeof resendCredentialsSchema>
