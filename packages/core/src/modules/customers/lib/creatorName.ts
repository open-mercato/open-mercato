const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type CreatorUserRecord = {
  name?: string | null
  deletedAt?: Date | string | null
}

/**
 * Normalize a server-resolved creator User record to a display name.
 * Strictly returns the user's trimmed `name` only (no email fallback, no raw UUIDs),
 * and returns `null` for missing or soft-deleted users.
 */
export function normalizeCreatorDisplayName(user: CreatorUserRecord | null | undefined): string | null {
  if (!user || user.deletedAt != null) return null
  const trimmed = typeof user.name === 'string' ? user.name.trim() : ''
  return trimmed && !UUID_SHAPE.test(trimmed) ? trimmed : null
}
