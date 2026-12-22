import type {
  ApplyInboundSourcesChangeInput,
  InboundSourceOption,
} from '@open-mercato/core/modules/communication_channels/lib/adapter'
import type { GmailLabel } from './gmail-client'

/**
 * Selected Gmail labels for a channel (see
 * .ai/specs/2026-11-29-channel-inbound-sources.md). Values are label ids, which
 * survive renames.
 */

export const GMAIL_INBOX = 'INBOX'

const NON_INBOUND_SYSTEM_LABELS = new Set(['SENT', 'DRAFT', 'SPAM', 'TRASH', 'CHAT'])
const OUTBOUND_LABELS = ['SENT', 'DRAFT']
const DISCARDED_LABELS = ['SPAM', 'TRASH']

/**
 * The configured label ids, or `null` when the channel uses the default
 * (nothing configured, or exactly INBOX) and must take the unchanged path.
 */
export function configuredGmailSources(sources: string[] | null | undefined): string[] | null {
  if (!Array.isArray(sources)) return null
  const unique: string[] = []
  for (const source of sources) {
    if (typeof source !== 'string' || source.length === 0) continue
    const id = source.toUpperCase() === GMAIL_INBOX ? GMAIL_INBOX : source
    if (!unique.includes(id)) unique.push(id)
  }
  if (unique.length === 0) return null
  if (unique.length === 1 && unique[0] === GMAIL_INBOX) return null
  return unique
}

/**
 * Labels a user may select: INBOX and user labels. Outbound and discarded
 * system labels are not inbound; other system labels (UNREAD, STARRED,
 * IMPORTANT, CATEGORY_*) describe state rather than where mail is filed.
 */
export function buildGmailInboundSourceOptions(labels: GmailLabel[]): InboundSourceOption[] {
  const options = labels
    .filter((label) => typeof label?.id === 'string' && label.id.length > 0)
    .map((label): InboundSourceOption => {
      const name = typeof label.name === 'string' && label.name.length > 0 ? label.name : label.id
      if (label.id === GMAIL_INBOX) return { id: GMAIL_INBOX, name: GMAIL_INBOX, selectable: true }
      if (label.type === 'user') return { id: label.id, name, selectable: true }
      if (NON_INBOUND_SYSTEM_LABELS.has(label.id)) {
        return { id: label.id, name, selectable: false, unselectableReason: 'not_inbound' }
      }
      return { id: label.id, name, selectable: false, unselectableReason: 'unsupported' }
    })
  return options.sort((left, right) => {
    if (left.id === GMAIL_INBOX) return -1
    if (right.id === GMAIL_INBOX) return 1
    if (left.selectable !== right.selectable) return left.selectable ? -1 : 1
    return left.name.localeCompare(right.name)
  })
}

/**
 * Whether a fetched message belongs to the selected labels. Labelling a whole
 * conversation also labels the user's own sent replies and drafts in it, so a
 * message carrying SENT or DRAFT counts only when it is also in INBOX and INBOX
 * is selected (mail the user sent to themselves). Spam and trash never count,
 * even when they also carry a selected label.
 */
export function acceptsGmailMessage(labelIds: string[] | undefined, sources: string[]): boolean {
  const labels = new Set(labelIds ?? [])
  if (!sources.some((source) => labels.has(source))) return false
  if (DISCARDED_LABELS.some((label) => labels.has(label))) return false
  if (OUTBOUND_LABELS.some((label) => labels.has(label))) {
    return labels.has(GMAIL_INBOX) && sources.includes(GMAIL_INBOX)
  }
  return true
}

export function intersectsSources(labelIds: string[] | undefined, sources: string[]): boolean {
  return Array.isArray(labelIds) && labelIds.some((label) => sources.includes(label))
}

/**
 * Rebase the sync state for a new label set (under the channel row lock).
 * Page tokens and the label index belong to queries over the previous set,
 * so they are dropped; `historyId` and a pending fallback snapshot are kept so
 * the next fetch restarts the same window with the new set.
 */
export function rebaseGmailStateForSources(input: ApplyInboundSourcesChangeInput): Record<string, unknown> {
  const state = { ...(input.channelState ?? {}) }
  delete state.pendingHistoryPageToken
  delete state.pendingMessagesPageToken
  delete state.pendingPageProgress
  delete state.pendingMessagesLabelIndex
  return state
}
