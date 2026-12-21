import type {
  ApplyInboundSourcesChangeInput,
  InboundSourceOption,
} from '@open-mercato/core/modules/communication_channels/lib/adapter'
import type { ImapMailboxInfo } from './imap-client'

/**
 * Selected IMAP mailboxes for a channel (see
 * .ai/specs/2026-11-29-channel-inbound-sources.md). INBOX keeps the cursor's
 * top-level `uidValidity` / `uidNext`; every other mailbox has an entry in
 * `channelState.folders`.
 */

export const IMAP_INBOX = 'INBOX'

export interface ImapFolderCursor {
  uidValidity?: number
  uidNext?: number
}

const NON_INBOUND_SPECIAL_USE = new Set(['\\Sent', '\\Drafts', '\\Trash', '\\Junk', '\\All'])
const UNSELECTABLE_FLAGS = new Set(['\\noselect', '\\nonexistent'])

function canonicalPath(path: string): string {
  return path.toUpperCase() === IMAP_INBOX ? IMAP_INBOX : path
}

function uniqueCanonical(sources: string[]): string[] {
  const out: string[] = []
  for (const source of sources) {
    if (typeof source !== 'string' || source.length === 0) continue
    const path = canonicalPath(source)
    if (!out.includes(path)) out.push(path)
  }
  return out
}

/**
 * The configured mailboxes, or `null` when the channel uses the default
 * (nothing configured, or exactly INBOX) and must take the unchanged path.
 */
export function configuredImapSources(sources: string[] | null | undefined): string[] | null {
  if (!Array.isArray(sources)) return null
  const unique = uniqueCanonical(sources)
  if (unique.length === 0) return null
  if (unique.length === 1 && unique[0] === IMAP_INBOX) return null
  return unique
}

export function effectiveImapSources(sources: string[] | null | undefined): string[] {
  return configuredImapSources(sources) ?? [IMAP_INBOX]
}

/**
 * Mailboxes a user may select. Outbound and discarded mail (special-use
 * `\Sent`, `\Drafts`, `\Trash`, `\Junk`, `\All`, and a literal `Sent` on a
 * server that declares no `\Sent`) is not inbound, because ingest records every
 * message as inbound. `\Noselect` containers cannot be read.
 */
export function buildInboundSourceOptions(mailboxes: ImapMailboxInfo[]): InboundSourceOption[] {
  const declaresSent = mailboxes.some((mailbox) => mailbox.specialUse === '\\Sent')
  const options = mailboxes.map((mailbox): InboundSourceOption => {
    const id = canonicalPath(mailbox.path)
    const name = id === IMAP_INBOX ? IMAP_INBOX : mailbox.path
    const flags = mailbox.flags.map((flag) => flag.toLowerCase())
    if (flags.some((flag) => UNSELECTABLE_FLAGS.has(flag))) {
      return { id, name, selectable: false, unselectableReason: 'not_selectable' }
    }
    if (mailbox.specialUse && NON_INBOUND_SPECIAL_USE.has(mailbox.specialUse)) {
      return { id, name, selectable: false, unselectableReason: 'not_inbound' }
    }
    if (!declaresSent && mailbox.path.toLowerCase() === 'sent') {
      return { id, name, selectable: false, unselectableReason: 'not_inbound' }
    }
    return { id, name, selectable: true }
  })
  const unique = new Map<string, InboundSourceOption>()
  for (const option of options) if (!unique.has(option.id)) unique.set(option.id, option)
  return Array.from(unique.values()).sort((left, right) => {
    if (left.id === IMAP_INBOX) return -1
    if (right.id === IMAP_INBOX) return 1
    return left.name.localeCompare(right.name)
  })
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function readCursor(value: unknown): ImapFolderCursor | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const candidate = value as { uidValidity?: unknown; uidNext?: unknown }
  const uidNext = toNumber(candidate.uidNext)
  if (uidNext === undefined) return undefined
  return { uidValidity: toNumber(candidate.uidValidity), uidNext }
}

/** Cursor per mailbox: INBOX from the top-level fields, others from `folders`. */
export function readImapFolderCursors(state: Record<string, unknown>): Map<string, ImapFolderCursor> {
  const cursors = new Map<string, ImapFolderCursor>()
  const inbox = readCursor({ uidValidity: state.uidValidity, uidNext: state.uidNext })
  if (inbox) cursors.set(IMAP_INBOX, inbox)
  const folders = state.folders
  if (folders && typeof folders === 'object' && !Array.isArray(folders)) {
    for (const [path, value] of Object.entries(folders as Record<string, unknown>)) {
      if (canonicalPath(path) === IMAP_INBOX) continue
      const cursor = readCursor(value)
      if (cursor) cursors.set(path, cursor)
    }
  }
  return cursors
}

function readStarts(plan: ApplyInboundSourcesChangeInput['plan']): Map<string, ImapFolderCursor> {
  const starts = new Map<string, ImapFolderCursor>()
  const raw = plan.data?.starts
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [path, value] of Object.entries(raw as Record<string, unknown>)) {
      const cursor = readCursor(value)
      if (cursor) starts.set(canonicalPath(path), cursor)
    }
  }
  return starts
}

/**
 * Rebase the cursor for a new set of mailboxes (under the channel row lock).
 * Mailboxes kept in the set keep their cursor; added ones start where the save
 * captured them (or bootstrap at the next poll); removed ones are dropped.
 * Restoring the default leaves exactly the default cursor keys.
 */
export function rebaseImapStateForSources(input: ApplyInboundSourcesChangeInput): Record<string, unknown> {
  const state = { ...(input.channelState ?? {}) }
  const previous = new Set(effectiveImapSources(input.previousSources))
  const next = effectiveImapSources(input.nextSources)
  const cursors = readImapFolderCursors(state)
  const starts = readStarts(input.plan)
  const pick = (path: string): ImapFolderCursor | undefined =>
    previous.has(path) && cursors.has(path) ? cursors.get(path) : starts.get(path)

  delete state.uidValidity
  delete state.uidNext
  delete state.lastFolder
  delete state.folders
  delete state.folderRotation

  if (next.includes(IMAP_INBOX)) {
    const inbox = pick(IMAP_INBOX)
    if (inbox?.uidValidity !== undefined) state.uidValidity = inbox.uidValidity
    if (inbox?.uidNext !== undefined) state.uidNext = inbox.uidNext
    state.lastFolder = IMAP_INBOX
  }
  const folderEntries: Array<[string, ImapFolderCursor]> = []
  for (const path of next) {
    if (path === IMAP_INBOX) continue
    const cursor = pick(path)
    if (cursor?.uidNext !== undefined) folderEntries.push([path, cursor])
  }
  if (folderEntries.length > 0) state.folders = Object.fromEntries(folderEntries)
  return state
}
