export function maskEmail(email: string): string {
  const trimmed = email.trim()
  const atIndex = trimmed.indexOf('@')
  if (atIndex <= 0) return maskGeneric(trimmed)
  const local = trimmed.slice(0, atIndex)
  const domain = trimmed.slice(atIndex + 1)
  const dotIndex = domain.lastIndexOf('.')
  const maskedLocal = local.length <= 1 ? '*' : `${local[0]}***`
  if (dotIndex <= 0) {
    return `${maskedLocal}@${domain[0] ?? '*'}***`
  }
  const host = domain.slice(0, dotIndex)
  const tld = domain.slice(dotIndex)
  const maskedHost = host.length <= 1 ? '*' : `${host[0]}${'*'.repeat(Math.min(6, Math.max(3, host.length - 1)))}`
  return `${maskedLocal}@${maskedHost}${tld}`
}

export function maskPhone(phone: string): string {
  const trimmed = phone.trim()
  const digits = trimmed.replace(/\D/g, '')
  if (digits.length <= 4) return '****'
  const prefix = trimmed.startsWith('+') ? `+${digits.slice(0, 2)} ` : ''
  const suffix = digits.slice(-2)
  return `${prefix}*** ** ${suffix}`
}

export function maskName(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (parts.length === 0) return '***'
  return parts
    .map((part) => (part.length <= 1 ? '*' : `${part[0]}${'*'.repeat(Math.min(3, part.length - 1))}`))
    .join(' ')
}

export function maskGeneric(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length <= 2) return '***'
  if (trimmed.length <= 5) return `${trimmed[0]}***`
  return `${trimmed[0]}***${trimmed.slice(-2)}`
}

export function maskIdentifierValue(kind: string, value: string): string {
  if (kind === 'email') return maskEmail(value)
  if (kind === 'phone') return maskPhone(value)
  return maskGeneric(value)
}

export function buildMaskedSubjectLabel(input: {
  displayName?: string | null
  email?: string | null
  phone?: string | null
  fallbackId: string
}): string {
  const segments: string[] = []
  if (input.displayName && input.displayName.trim().length > 0) {
    segments.push(maskName(input.displayName))
  }
  if (input.email && input.email.trim().length > 0) {
    segments.push(maskEmail(input.email))
  } else if (segments.length === 0 && input.phone && input.phone.trim().length > 0) {
    segments.push(maskPhone(input.phone))
  }
  if (segments.length === 0) {
    return maskGeneric(input.fallbackId)
  }
  return segments.join(', ')
}
