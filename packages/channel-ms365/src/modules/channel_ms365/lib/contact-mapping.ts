/**
 * Graph contact → CRM mapping (spec § Field mapping). Pure functions: the
 * match candidate for `customerContactMatchService`, the review-row preview,
 * and the `customers.people.create` / `customers.companies.create` inputs.
 *
 * Length limits and the email / phone rules mirror
 * `packages/core/src/modules/customers/data/validators.ts`
 * (`personCreateSchema`, `companyCreateSchema`); the customers command still
 * validates every input, these limits only keep a valid contact from being
 * rejected for an over-long field.
 */

import { z } from 'zod'
import { isValidPhoneNumber } from '@open-mercato/shared/lib/phone'
import type { GraphContact } from './graph-contacts-client'

export const MS365_CONTACTS_SOURCE = 'ms365_contacts'
export const PERSON_NAME_MAX_LENGTH = 120
export const DISPLAY_NAME_MAX_LENGTH = 200
export const JOB_TITLE_MAX_LENGTH = 150
export const DEPARTMENT_MAX_LENGTH = 150
export const EMAIL_MAX_LENGTH = 320
export const PHONE_MAX_LENGTH = 50
export const COMPANY_DOMAIN_MAX_LENGTH = 200
export const CONTACT_EMAILS_LIMIT = 5

export type ContactMappingNote =
  | 'first_name_truncated'
  | 'last_name_truncated'
  | 'display_name_truncated'
  | 'job_title_truncated'
  | 'department_truncated'
  | 'company_name_truncated'
  | 'email_dropped'
  | 'phone_dropped'

export type ContactNameOverride = { firstName: string; lastName: string }

export type ContactMatchCandidate = { key: string; emails: string[] }

export type ContactPreview = {
  contactId: string
  displayName: string | null
  givenName: string | null
  surname: string | null
  emails: string[]
  phone: string | null
  companyName: string | null
  jobTitle: string | null
  needsName: boolean
}

export type Ms365PersonCreateInput = {
  tenantId: string
  organizationId: string
  firstName: string
  lastName: string
  displayName: string
  primaryEmail?: string
  primaryPhone?: string
  jobTitle?: string
  department?: string
  companyEntityId?: string
  ownerUserId?: string
  source: typeof MS365_CONTACTS_SOURCE
}

export type Ms365CompanyCreateInput = {
  tenantId: string
  organizationId: string
  displayName: string
  domain: string
  ownerUserId?: string
  source: typeof MS365_CONTACTS_SOURCE
}

export type PersonMappingOptions = {
  tenantId: string
  organizationId: string
  /** The normalized business domain of the company decision; its email becomes `primaryEmail`. */
  companyDomain?: string | null
  companyEntityId?: string | null
  ownerUserId?: string | null
  nameOverride?: ContactNameOverride | null
}

export type PersonMappingResult =
  | { ok: true; input: Ms365PersonCreateInput; notes: ContactMappingNote[] }
  | { ok: false; code: 'name_missing'; notes: ContactMappingNote[] }

const emailSchema = z.string().email().max(EMAIL_MAX_LENGTH)
const DOMAIN_FORBIDDEN_CHARACTERS = /[\s@/:]/

function cleanText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.replace(/\s+/g, ' ').trim()
  return trimmed.length > 0 ? trimmed : null
}

function truncate(value: string, max: number): { value: string; truncated: boolean } {
  if (value.length <= max) return { value, truncated: false }
  let cut = value.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return { value: cut.trimEnd(), truncated: true }
}

function truncateWithNote(
  value: string | null,
  max: number,
  note: ContactMappingNote,
  notes: ContactMappingNote[],
): string | null {
  if (value === null) return null
  const result = truncate(value, max)
  if (result.truncated) notes.push(note)
  return result.value.length > 0 ? result.value : null
}

/**
 * The comparable domain of a host or email domain: lowercased, a leading `@`
 * or `www.` and trailing dots stripped; `null` unless it looks like a domain
 * (no whitespace, `@`, `/` or `:`, and an inner dot). Same rule as the
 * customers `normalizeDomains`.
 */
export function normalizeBusinessDomain(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const domain = value.trim().toLowerCase().replace(/^@/, '').replace(/\.+$/, '').replace(/^www\./, '')
  if (!domain || DOMAIN_FORBIDDEN_CHARACTERS.test(domain) || !domain.slice(1, -1).includes('.')) return null
  if (domain.length > COMPANY_DOMAIN_MAX_LENGTH) return null
  return domain
}

/** The normalized domain of an email address, or `null`. */
export function emailDomain(email: string | null | undefined): string | null {
  if (typeof email !== 'string') return null
  const at = email.lastIndexOf('@')
  if (at <= 0 || at === email.length - 1) return null
  return normalizeBusinessDomain(email.slice(at + 1))
}

/** Domains of the importer's own mailboxes, passed as `excludeDomains` so colleagues never get a company. */
export function mailboxDomains(emails: readonly (string | null | undefined)[]): string[] {
  const domains = new Set<string>()
  for (const email of emails) {
    const domain = emailDomain(email)
    if (domain) domains.add(domain)
  }
  return Array.from(domains)
}

function isValidEmail(value: string): boolean {
  return emailSchema.safeParse(value).success
}

/**
 * The contact's valid addresses in Graph order, trimmed and de-duplicated
 * case-insensitively (original casing kept), at most `CONTACT_EMAILS_LIMIT`.
 */
export function collectContactEmails(contact: Pick<GraphContact, 'emailAddresses'>): { emails: string[]; dropped: boolean } {
  const emails: string[] = []
  const seen = new Set<string>()
  let dropped = false
  for (const entry of contact.emailAddresses) {
    const address = entry.address.trim()
    if (!isValidEmail(address)) {
      dropped = true
      continue
    }
    const key = address.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (emails.length < CONTACT_EMAILS_LIMIT) emails.push(address)
  }
  return { emails, dropped }
}

/** The input for `customerContactMatchService.matchContacts` (keyed by the Graph contact id). */
export function toMatchCandidate(contact: Pick<GraphContact, 'id' | 'emailAddresses'>): ContactMatchCandidate {
  return {
    key: contact.id,
    emails: collectContactEmails(contact).emails.map((email) => email.toLowerCase()),
  }
}

/**
 * `primaryEmail`: the email whose domain produced the company decision, else
 * the first valid email, else `null`.
 */
export function pickPrimaryEmail(emails: readonly string[], companyDomain?: string | null): string | null {
  const normalizedDomain = normalizeBusinessDomain(companyDomain ?? null)
  if (normalizedDomain) {
    const atDomain = emails.find((email) => emailDomain(email) === normalizedDomain)
    if (atDomain) return atDomain
  }
  return emails[0] ?? null
}

function rawPhoneCandidates(contact: Pick<GraphContact, 'mobilePhone' | 'businessPhones'>): string[] {
  const candidates: string[] = []
  const mobile = cleanText(contact.mobilePhone)
  if (mobile) candidates.push(mobile)
  const business = cleanText(contact.businessPhones[0] ?? null)
  if (business) candidates.push(business)
  return candidates
}

/** The phone shown on the review row: `mobilePhone` → `businessPhones[0]`, unvalidated. */
export function previewPhone(contact: Pick<GraphContact, 'mobilePhone' | 'businessPhones'>): string | null {
  return rawPhoneCandidates(contact)[0] ?? null
}

/**
 * `primaryPhone`: the first of `mobilePhone`, `businessPhones[0]` that the
 * customers phone rule accepts (international `+` format, ≤ 50 characters).
 * `dropped` is set when a present number was rejected.
 */
export function pickPrimaryPhone(contact: Pick<GraphContact, 'mobilePhone' | 'businessPhones'>): { phone: string | null; dropped: boolean } {
  let dropped = false
  for (const candidate of rawPhoneCandidates(contact)) {
    if (candidate.length <= PHONE_MAX_LENGTH && isValidPhoneNumber(candidate)) return { phone: candidate, dropped }
    dropped = true
  }
  return { phone: null, dropped }
}

function splitDisplayName(displayName: string | null): { first: string | null; rest: string | null } {
  if (!displayName || displayName.includes('@')) return { first: null, rest: null }
  const tokens = displayName.split(' ').filter((token) => token.length > 0)
  if (tokens.length === 0) return { first: null, rest: null }
  return { first: tokens[0], rest: tokens.length > 1 ? tokens.slice(1).join(' ') : null }
}

export type ResolvedContactName = {
  firstName: string | null
  lastName: string | null
  displayName: string | null
  needsName: boolean
}

/**
 * Name fallback chain: override → `givenName` / `surname` → tokens of
 * `displayName` (first token, remaining tokens; never split an email-shaped
 * display name). An override also replaces the Graph `displayName`. `needsName` is set while either part is missing. Values are
 * not truncated here.
 */
export function resolveContactName(
  contact: Pick<GraphContact, 'displayName' | 'givenName' | 'surname'>,
  override?: ContactNameOverride | null,
): ResolvedContactName {
  const overrideFirst = cleanText(override?.firstName)
  const overrideLast = cleanText(override?.lastName)
  const displayName = cleanText(contact.displayName)
  const split = splitDisplayName(displayName)
  const usableOverride = overrideFirst !== null && overrideLast !== null
  const firstName = usableOverride ? overrideFirst : cleanText(contact.givenName) ?? split.first
  const lastName = usableOverride ? overrideLast : cleanText(contact.surname) ?? split.rest
  const fullName = firstName && lastName ? `${firstName} ${lastName}` : null
  return {
    firstName,
    lastName,
    displayName: usableOverride ? fullName : displayName ?? fullName,
    needsName: firstName === null || lastName === null,
  }
}

/** The review-row projection (`GET /api/channel_ms365/contacts` item fields owned by the contact). */
export function toContactPreview(contact: GraphContact): ContactPreview {
  const name = resolveContactName(contact)
  return {
    contactId: contact.id,
    displayName: cleanText(contact.displayName),
    givenName: cleanText(contact.givenName),
    surname: cleanText(contact.surname),
    emails: collectContactEmails(contact).emails,
    phone: previewPhone(contact),
    companyName: cleanText(contact.companyName),
    jobTitle: cleanText(contact.jobTitle),
    needsName: name.needsName,
  }
}

/**
 * Build the `customers.people.create` input from a (re-read) Graph contact.
 * Returns `name_missing` when the fallback chain still lacks a first or last
 * name; drops and truncations are listed in `notes`. Consent fields are never
 * set.
 */
export function mapContactToPersonInput(contact: GraphContact, options: PersonMappingOptions): PersonMappingResult {
  const notes: ContactMappingNote[] = []
  const name = resolveContactName(contact, options.nameOverride)
  if (name.needsName || name.firstName === null || name.lastName === null) {
    return { ok: false, code: 'name_missing', notes }
  }
  const firstName = truncateWithNote(name.firstName, PERSON_NAME_MAX_LENGTH, 'first_name_truncated', notes)
  const lastName = truncateWithNote(name.lastName, PERSON_NAME_MAX_LENGTH, 'last_name_truncated', notes)
  if (!firstName || !lastName) return { ok: false, code: 'name_missing', notes }
  const displayName =
    truncateWithNote(name.displayName ?? `${firstName} ${lastName}`, DISPLAY_NAME_MAX_LENGTH, 'display_name_truncated', notes) ??
    `${firstName} ${lastName}`

  const { emails, dropped: emailDropped } = collectContactEmails(contact)
  if (emailDropped) notes.push('email_dropped')
  const primaryEmail = pickPrimaryEmail(emails, options.companyDomain)
  const { phone, dropped: phoneDropped } = pickPrimaryPhone(contact)
  if (phoneDropped) notes.push('phone_dropped')
  const jobTitle = truncateWithNote(cleanText(contact.jobTitle), JOB_TITLE_MAX_LENGTH, 'job_title_truncated', notes)
  const department = truncateWithNote(cleanText(contact.department), DEPARTMENT_MAX_LENGTH, 'department_truncated', notes)

  const input: Ms365PersonCreateInput = {
    tenantId: options.tenantId,
    organizationId: options.organizationId,
    firstName,
    lastName,
    displayName,
    source: MS365_CONTACTS_SOURCE,
    ...(primaryEmail ? { primaryEmail } : {}),
    ...(phone ? { primaryPhone: phone } : {}),
    ...(jobTitle ? { jobTitle } : {}),
    ...(department ? { department } : {}),
    ...(options.companyEntityId ? { companyEntityId: options.companyEntityId } : {}),
    ...(options.ownerUserId ? { ownerUserId: options.ownerUserId } : {}),
  }
  return { ok: true, input, notes }
}

/** Default name for a "Create company" decision: `companyName` → the domain. */
export function suggestCompanyName(contact: Pick<GraphContact, 'companyName'>, domain: string): string {
  const fromContact = cleanText(contact.companyName)
  return truncate(fromContact ?? domain, DISPLAY_NAME_MAX_LENGTH).value
}

/**
 * Build the `customers.companies.create` input: display name from the
 * user-edited name → `companyName` → domain; `null` when the domain is not a
 * valid business domain.
 */
export function mapCompanyCreateInput(input: {
  tenantId: string
  organizationId: string
  domain: string
  contact: Pick<GraphContact, 'companyName'>
  name?: string | null
  ownerUserId?: string | null
}): { input: Ms365CompanyCreateInput; notes: ContactMappingNote[] } | null {
  const domain = normalizeBusinessDomain(input.domain)
  if (!domain) return null
  const notes: ContactMappingNote[] = []
  const candidate = cleanText(input.name) ?? cleanText(input.contact.companyName) ?? domain
  const displayName = truncateWithNote(candidate, DISPLAY_NAME_MAX_LENGTH, 'company_name_truncated', notes) ?? domain
  return {
    input: {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      displayName,
      domain,
      source: MS365_CONTACTS_SOURCE,
      ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
    },
    notes,
  }
}
