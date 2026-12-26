import { z } from 'zod'

/**
 * Every thread and proposal writer stamps `updated_at` with the application clock, so hosts
 * may disagree by a few seconds. `/thread/events` lists proposals updated after `since` minus
 * this window (spec §6.2, D-AS5-2); repeating a proposal the client already re-read is harmless.
 */
export const ASSISTED_SELLING_EVENTS_CLOCK_SKEW_MS = 120_000

const CURSOR_VERSION_PREFIX = 'v1:'

/** The opaque `/thread/events` cursor: `base64url('v1:' + thread.updatedAt.toISOString())`. */
export function encodeAssistedSellingEventsCursor(updatedAt: Date): string {
  return Buffer.from(`${CURSOR_VERSION_PREFIX}${updatedAt.toISOString()}`, 'utf8').toString('base64url')
}

/** The instant a v1 cursor names, or `null` for anything this route did not issue. */
export function decodeAssistedSellingEventsCursor(cursor: string): Date | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
  if (!decoded.startsWith(CURSOR_VERSION_PREFIX)) return null
  const iso = decoded.slice(CURSOR_VERSION_PREFIX.length)
  const instant = new Date(iso)
  if (Number.isNaN(instant.getTime()) || instant.toISOString() !== iso) return null
  return instant
}

/** RFC 9110 weak comparison of `If-None-Match`: `W/` and quotes are stripped, a list is split, `*` matches. */
export function ifNoneMatchNamesCursor(header: string | null, cursor: string): boolean {
  if (!header) return false
  return header
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .some((entry) => {
      if (entry === '*') return true
      const tag = entry.startsWith('W/') ? entry.slice(2) : entry
      const opaque = tag.length >= 2 && tag.startsWith('"') && tag.endsWith('"') ? tag.slice(1, -1) : tag
      return opaque === cursor
    })
}

export const assistedSellingEventsQuerySchema = z.object({
  since: z
    .string()
    .refine((value) => decodeAssistedSellingEventsCursor(value) !== null, { message: 'Not a cursor issued by this route' })
    .optional(),
})
