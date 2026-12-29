import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { normalizeAuthorUserId } from '@open-mercato/shared/lib/commands/helpers'

export function resolveTimesheetStaffUserId(auth: AuthContext): string | null {
  const subject = auth?.sub
  if (typeof subject !== 'string' || !subject || auth?.isApiKey || subject.startsWith('api_key:')) return null
  return subject
}

export function resolveTimesheetAuditUserId(auth: AuthContext): string | null {
  return auth?.isApiKey
    ? normalizeAuthorUserId(null, { sub: auth.userId })
    : resolveTimesheetStaffUserId(auth)
}
