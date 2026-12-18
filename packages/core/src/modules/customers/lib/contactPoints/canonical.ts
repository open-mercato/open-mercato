import { z } from 'zod'
import { validatePhoneNumber } from '@open-mercato/shared/lib/phone'
import type { CustomerContactPointNormalizationState, CustomerEntityKind } from '../../data/entities'
import { CONTACT_POINT_EMAIL_MAX_LENGTH, CONTACT_POINT_PHONE_MAX_LENGTH, type ContactPointKind } from './constants'

const emailSchema = z.string().email().max(CONTACT_POINT_EMAIL_MAX_LENGTH)

const trimmableCharacter = /^[\p{White_Space}\u200B\uFEFF]$/u

export function trimContactValue(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && trimmableCharacter.test(value[start])) start += 1
  while (end > start && trimmableCharacter.test(value[end - 1])) end -= 1
  return value.slice(start, end)
}

export function canonicalizeEmail(value: string): string | null {
  const parsed = emailSchema.safeParse(trimContactValue(value))
  return parsed.success ? parsed.data.toLowerCase() : null
}

export function canonicalizePhone(value: string): string | null {
  const trimmed = trimContactValue(value)
  if (!trimmed || trimmed.length > CONTACT_POINT_PHONE_MAX_LENGTH) return null
  const { valid, digits } = validatePhoneNumber(trimmed)
  if (!valid || !digits || digits.startsWith('0')) return null
  return `+${digits}`
}

export type ContactPointIdentity = {
  value: string
  normalizedValue: string | null
  normalizationState: CustomerContactPointNormalizationState
}

export function buildContactPointIdentity(input: {
  kind: ContactPointKind
  value: string
  allowLegacyUnparsed?: boolean
}): ContactPointIdentity | null {
  const trimmed = trimContactValue(input.value)
  const normalizedValue = input.kind === 'email' ? canonicalizeEmail(trimmed) : canonicalizePhone(trimmed)
  if (normalizedValue !== null) {
    return { value: input.kind === 'email' ? trimmed : normalizedValue, normalizedValue, normalizationState: 'valid' }
  }
  if (trimmed && input.allowLegacyUnparsed) {
    return { value: trimmed, normalizedValue: null, normalizationState: 'legacy_unparsed' }
  }
  return null
}

export function contactPointIdentityKey(point: ContactPointIdentity): string {
  if (point.normalizationState === 'legacy_unparsed') return trimContactValue(point.value)
  if (point.normalizedValue === null) throw new Error('[internal] Valid contact point has no normalized value')
  return point.normalizedValue
}

export function projectionIdentityKey(kind: ContactPointKind, projection: string | null | undefined): string | null {
  if (projection == null) return null
  const point = buildContactPointIdentity({ kind, value: projection, allowLegacyUnparsed: true })
  return point && contactPointIdentityKey(point)
}

export function projectionSpelling(input: ContactPointIdentity & {
  parentKind: CustomerEntityKind
  kind: ContactPointKind
}): string {
  return input.parentKind === 'person' && input.kind === 'email' ? contactPointIdentityKey(input) : input.value
}
