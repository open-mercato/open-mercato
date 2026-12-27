export const MAX_EXTERNAL_SENDER_NAME_LENGTH = 255

function normalizeHeaderPart(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  return cleaned.length > 0 ? cleaned : null
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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

  if (!normalizedEmail) {
    if (!normalizedName) return null
    if (maxLength && normalizedName.length > maxLength) {
      return normalizedName.slice(0, maxLength).trimEnd() || null
    }
    return normalizedName
  }

  if (!normalizedName) {
    if (maxLength && normalizedEmail.length > maxLength) return null
    return normalizedEmail
  }

  const lowerName = normalizedName.toLowerCase()
  const lowerEmail = normalizedEmail.toLowerCase()
  const emailTag = `<${normalizedEmail}>`
  const lowerEmailTag = emailTag.toLowerCase()

  if (lowerName === lowerEmail || lowerName === lowerEmailTag) {
    if (maxLength && normalizedEmail.length > maxLength) return null
    return normalizedEmail
  }

  if (lowerName.endsWith(lowerEmailTag)) {
    if (!maxLength || normalizedName.length <= maxLength) return normalizedName
    const suffix = ` ${emailTag}`
    const maxPrefixLength = maxLength - suffix.length
    if (maxPrefixLength <= 0) {
      return normalizedEmail.length <= maxLength ? normalizedEmail : null
    }
    const prefix = normalizedName.replace(new RegExp(`\\s*${escapeRegExp(emailTag)}$`, 'i'), '').trim()
    if (!prefix) {
      return normalizedEmail.length <= maxLength ? normalizedEmail : null
    }
    const truncatedPrefix = prefix.slice(0, maxPrefixLength).trimEnd()
    return truncatedPrefix ? `${truncatedPrefix}${suffix}` : (normalizedEmail.length <= maxLength ? normalizedEmail : null)
  }

  const combined = `${normalizedName} ${emailTag}`
  if (!maxLength || combined.length <= maxLength) return combined

  const suffix = ` ${emailTag}`
  const maxNameLength = maxLength - suffix.length
  if (maxNameLength <= 0) {
    return normalizedEmail.length <= maxLength ? normalizedEmail : null
  }
  const truncatedName = normalizedName.slice(0, maxNameLength).trimEnd()
  return truncatedName ? `${truncatedName}${suffix}` : (normalizedEmail.length <= maxLength ? normalizedEmail : null)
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
