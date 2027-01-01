import { isAllowedMeetingUrl } from '@open-mercato/shared/lib/url/meetingEntryPoint'

// Provider URLs may come from older records as well as current adapter responses.
export function sanitizeExternalHttpUrl(value: string | null | undefined): string | null {
  return value && isAllowedMeetingUrl(value) ? value.trim() : null
}
