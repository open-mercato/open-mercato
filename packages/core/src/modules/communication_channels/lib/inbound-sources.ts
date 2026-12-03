import { z } from 'zod'
import type { InboundSourceIssue, InboundSourceOption } from './adapter'

/**
 * Per-channel inbound sources (IMAP mailbox paths, Gmail label ids).
 * See .ai/specs/2026-11-29-channel-inbound-sources.md.
 */

export const INBOUND_SOURCES_MAX_ENTRIES = 20
export const INBOUND_SOURCE_MAX_LENGTH = 512
export const DEFAULT_INBOUND_SOURCE = 'INBOX'
export const INBOUND_SOURCES_RESOURCE_KIND = 'communication_channels.channel_inbound_sources'
export const INBOUND_SOURCES_MANAGE_FEATURE = 'communication_channels.channel.inbound_sources.manage'
export const INBOUND_SOURCE_ISSUE_ERROR_PREFIX = 'inbound_source_unavailable:'

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

export const inboundSourceEntrySchema = z
  .string()
  .min(1)
  .max(INBOUND_SOURCE_MAX_LENGTH)
  .refine((value) => !CONTROL_CHARACTERS.test(value), { message: 'Source contains control characters' })

export const inboundSourcesBodySchema = z
  .object({
    inboundSources: z
      .array(inboundSourceEntrySchema)
      .min(1, 'Select at least one source')
      .max(INBOUND_SOURCES_MAX_ENTRIES, `Select at most ${INBOUND_SOURCES_MAX_ENTRIES} sources`)
      .nullable(),
  })
  .strict()

export type InboundSourcesBody = z.infer<typeof inboundSourcesBodySchema>

export type InboundSourceErrorCode = 'unknown_source' | 'not_inbound' | 'not_selectable' | 'unsupported'

export type InboundSourcesSelection =
  | { ok: true; sources: string[] | null }
  | { ok: false; fieldErrors: Record<string, string>; codes: Record<string, InboundSourceErrorCode> }

/**
 * Reads the stored column defensively: anything but a non-empty array of
 * non-empty strings is the provider default (`null`).
 */
export function readStoredInboundSources(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const entries = value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  return entries.length > 0 ? entries : null
}

export function isDefaultInboundSources(sources: string[] | null | undefined): boolean {
  return !sources || sources.length === 0 || (sources.length === 1 && sources[0] === DEFAULT_INBOUND_SOURCE)
}

export function effectiveInboundSources(sources: string[] | null | undefined): string[] {
  return isDefaultInboundSources(sources) ? [DEFAULT_INBOUND_SOURCE] : (sources as string[])
}

/**
 * Version token of the setting: when it was last changed, or when the channel
 * was created while it has never been changed. Never moves on polls.
 */
export function inboundSourcesVersion(channel: {
  inboundSourcesUpdatedAt?: Date | null
  createdAt?: Date | null
}): string | null {
  const value = channel.inboundSourcesUpdatedAt ?? channel.createdAt ?? null
  if (!value) return null
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

function canonicalEntry(entry: string, optionsById: Map<string, InboundSourceOption>): string {
  if (optionsById.has(entry)) return entry
  if (entry.toUpperCase() === DEFAULT_INBOUND_SOURCE && optionsById.has(DEFAULT_INBOUND_SOURCE)) {
    return DEFAULT_INBOUND_SOURCE
  }
  return entry
}

/**
 * Validates requested sources against the provider's list. Entries are
 * canonicalized (`inbox` → `INBOX`) and deduplicated; exactly `['INBOX']` is
 * stored as `null` so the default has one representation.
 */
export function resolveInboundSourcesSelection(
  requested: string[] | null,
  available: InboundSourceOption[],
): InboundSourcesSelection {
  if (requested === null) return { ok: true, sources: null }
  const optionsById = new Map(available.map((option) => [option.id, option]))
  const fieldErrors: Record<string, string> = {}
  const codes: Record<string, InboundSourceErrorCode> = {}
  const accepted: string[] = []
  const seen = new Set<string>()
  requested.forEach((raw, index) => {
    const entry = canonicalEntry(raw, optionsById)
    const option = optionsById.get(entry)
    const key = `inboundSources.${index}`
    if (!option) {
      fieldErrors[key] = `[internal] Unknown source: ${raw}`
      codes[key] = 'unknown_source'
      return
    }
    if (!option.selectable) {
      const code = option.unselectableReason ?? 'not_selectable'
      fieldErrors[key] = `[internal] Source cannot be selected (${code}): ${option.name}`
      codes[key] = code
      return
    }
    if (seen.has(entry)) return
    seen.add(entry)
    accepted.push(entry)
  })
  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors, codes }
  return { ok: true, sources: isDefaultInboundSources(accepted) ? null : accepted }
}

export function missingInboundSources(
  configured: string[] | null,
  available: InboundSourceOption[],
): string[] {
  if (!configured) return []
  const ids = new Set(available.map((option) => option.id))
  return configured.filter((entry) => !ids.has(entry))
}

export function formatInboundSourceIssuesError(issues: InboundSourceIssue[]): string {
  const sources = Array.from(new Set(issues.map((issue) => issue.source))).slice(0, INBOUND_SOURCES_MAX_ENTRIES)
  return `${INBOUND_SOURCE_ISSUE_ERROR_PREFIX}${JSON.stringify(sources)}`
}

export function isInboundSourceIssueError(lastError: string | null | undefined): boolean {
  return typeof lastError === 'string' && lastError.startsWith(INBOUND_SOURCE_ISSUE_ERROR_PREFIX)
}

export function parseInboundSourceIssueError(lastError: string | null | undefined): string[] {
  if (!isInboundSourceIssueError(lastError)) return []
  try {
    const parsed = JSON.parse((lastError as string).slice(INBOUND_SOURCE_ISSUE_ERROR_PREFIX.length)) as unknown
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}
