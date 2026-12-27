export const MAX_EXTERNAL_SENDER_NAME_LENGTH = 255

function normalizeHeaderPart(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  return cleaned.length > 0 ? cleaned : null
}

/**
 * Formats an external email sender label so the external address is always
 * visible alongside any display name (e.g. `Alice <alice@example.com>`).
 * Prevents a forged display name (such as a colleague's name) from hiding
 * the external email address.
 */
export function formatExternalEmailSender(
  name: string | null | undefined,
  email: string | null | undefined,
  maxLength?: number,
): string | null {
  const normalizedName = normalizeHeaderPart(name)
  const normalizedEmail = normalizeHeaderPart(email)
  const limit = typeof maxLength === 'number' && maxLength > 0 ? maxLength : undefined

  if (!normalizedEmail) {
    if (!normalizedName) return null
    if (limit && normalizedName.length > limit) {
      return normalizedName.slice(0, limit).trimEnd() || null
    }
    return normalizedName
  }

  if (!normalizedName) {
    if (limit && normalizedEmail.length > limit) return null
    return normalizedEmail
  }

  const lowerName = normalizedName.toLowerCase()
  const lowerEmail = normalizedEmail.toLowerCase()
  const emailTag = `<${normalizedEmail}>`
  const lowerEmailTag = emailTag.toLowerCase()

  if (lowerName === lowerEmail || lowerName === lowerEmailTag) {
    if (limit && normalizedEmail.length > limit) return null
    return normalizedEmail
  }

  const hasTrailingEmailTag =
    normalizedName.length >= emailTag.length &&
    normalizedName.slice(-emailTag.length).toLowerCase() === lowerEmailTag

  if (hasTrailingEmailTag) {
    if (!limit || normalizedName.length <= limit) return normalizedName
    const suffix = ` ${emailTag}`
    const maxPrefixLength = limit - suffix.length
    if (maxPrefixLength <= 0) {
      return normalizedEmail.length <= limit ? normalizedEmail : null
    }
    const prefix = normalizedName.slice(0, normalizedName.length - emailTag.length).trimEnd()
    if (!prefix) {
      return normalizedEmail.length <= limit ? normalizedEmail : null
    }
    const truncatedPrefix = prefix.slice(0, maxPrefixLength).trimEnd()
    return truncatedPrefix ? `${truncatedPrefix}${suffix}` : (normalizedEmail.length <= limit ? normalizedEmail : null)
  }

  const combined = `${normalizedName} ${emailTag}`
  if (!limit || combined.length <= limit) return combined

  const suffix = ` ${emailTag}`
  const maxNameLength = limit - suffix.length
  if (maxNameLength <= 0) {
    return normalizedEmail.length <= limit ? normalizedEmail : null
  }
  const truncatedName = normalizedName.slice(0, maxNameLength).trimEnd()
  return truncatedName ? `${truncatedName}${suffix}` : (normalizedEmail.length <= limit ? normalizedEmail : null)
}

/**
 * Computes the `externalName` value stored on a mirrored `Message` record for
 * an incoming external email. Returns `undefined` when no distinct display name
 * exists so callers fall back cleanly to `externalEmail` without duplication.
 */
export function formatExternalEmailDisplayName(
  name: string | null | undefined,
  email: string | null | undefined,
): string | undefined {
  const normalizedName = normalizeHeaderPart(name)
  const normalizedEmail = normalizeHeaderPart(email)
  if (!normalizedName) return undefined
  if (!normalizedEmail) {
    return normalizedName.slice(0, MAX_EXTERNAL_SENDER_NAME_LENGTH).trimEnd() || undefined
  }
  const formatted = formatExternalEmailSender(normalizedName, normalizedEmail, MAX_EXTERNAL_SENDER_NAME_LENGTH)
  if (!formatted || formatted.toLowerCase() === normalizedEmail.toLowerCase()) {
    return undefined
  }
  return formatted
}
