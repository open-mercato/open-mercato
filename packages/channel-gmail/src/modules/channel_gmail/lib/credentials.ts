import { z } from 'zod'
import {
  googleClientCredentialsSchema,
  googleUserCredentialsSchema,
  parseScopes as parseGoogleScopes,
  type GoogleClientCredentials,
  type GoogleUserCredentials,
} from '@open-mercato/google-auth'

export const gmailClientCredentialsSchema = googleClientCredentialsSchema
export type GmailClientCredentials = GoogleClientCredentials

export const gmailUserCredentialsSchema = googleUserCredentialsSchema
export type GmailUserCredentials = GoogleUserCredentials

export const gmailPageProgressSchema = z.object({
  consumedIds: z.array(z.string()),
  maxResults: z.number().int().positive().max(500).optional(),
})

export const gmailChannelStateSchema = z
  .object({
    historyId: z.union([z.string(), z.number()]).optional(),
    lastSyncedAt: z.string().datetime().optional(),
    pendingHistoryPageToken: z.string().optional(),
    pendingMessagesPageToken: z.string().optional(),
    pendingMessagesHistoryIdSnapshot: z.string().optional(),
    pendingPageProgress: gmailPageProgressSchema.optional(),
    pendingMessagesLabelIndex: z.number().int().nonnegative().optional(),
  })
  .partial()
  .passthrough()

export type GmailChannelState = z.infer<typeof gmailChannelStateSchema>

export const GMAIL_DEFAULT_SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
]

export function parseScopes(value: string | undefined): string[] {
  return parseGoogleScopes(value, GMAIL_DEFAULT_SCOPES)
}
