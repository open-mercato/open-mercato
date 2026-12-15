import { z } from 'zod'

export const mailkubeCredentialsSchema = z.object({
  apiKey: z.string().min(1),
  fromAddress: z.string().email(),
})

export type MailkubeCredentials = z.infer<typeof mailkubeCredentialsSchema>
