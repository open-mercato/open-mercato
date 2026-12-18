export const MEETING_ENTRY_POINT_TYPES = ['video', 'phone', 'sip', 'more'] as const

export type MeetingEntryPointType = (typeof MEETING_ENTRY_POINT_TYPES)[number]

const MAX_MEETING_URI_LENGTH = 2048
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/

function normalizeMeetingUri(uri: unknown): string | null {
  if (typeof uri !== 'string') return null
  const trimmed = uri.trim()
  if (!trimmed || trimmed.length > MAX_MEETING_URI_LENGTH) return null
  if (CONTROL_CHAR_PATTERN.test(trimmed)) return null
  return trimmed
}

/**
 * Pure scheme allowlist for `meetingDetails.entryPoints[].uri`:
 * - `video` / `more` -> `https:` only (with non-empty hostname)
 * - `phone` -> `tel:` only (with non-empty target)
 * - `sip` -> `sip:` or `sips:` only (with non-empty target)
 * Anything else (including `http:`, `javascript:`, `data:`) is rejected.
 */
export function isAllowedMeetingEntryPointUri(
  type: MeetingEntryPointType | string,
  uri: string,
): boolean {
  const normalized = normalizeMeetingUri(uri)
  if (!normalized) return false

  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    return false
  }

  const protocol = parsed.protocol.toLowerCase()
  switch (type) {
    case 'video':
    case 'more':
      return protocol === 'https:' && parsed.hostname.length > 0
    case 'phone': {
      if (protocol !== 'tel:') return false
      const target = normalized.slice(4).trim()
      return target.length > 0 && !/\s/.test(target)
    }
    case 'sip': {
      if (protocol !== 'sip:' && protocol !== 'sips:') return false
      const target = normalized.slice(protocol.length).trim()
      return target.length > 0 && !/\s/.test(target)
    }
    default:
      return false
  }
}

/**
 * Scheme allowlist for top-level `meetingUrl` (`http:` or `https:` with non-empty hostname, <= 2048 chars).
 * Rejects `javascript:`, `data:`, and non-http(s) schemes.
 */
export function isAllowedMeetingUrl(uri: string): boolean {
  const normalized = normalizeMeetingUri(uri)
  if (!normalized) return false

  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    return false
  }

  const protocol = parsed.protocol.toLowerCase()
  return (protocol === 'https:' || protocol === 'http:') && parsed.hostname.length > 0
}
