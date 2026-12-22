import type { EntityManager } from '@mikro-orm/postgresql'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ElevenLabsConversation } from '../../data/entities'
import { customerSubjectKind } from '../customer-subjects'
import type { PostCallResolution } from './mapping'

const logger = createLogger('elevenlabs').child({ component: 'subject-note' })

/** `customers` command that writes a note on a person / company timeline (resolved by id, never imported). */
export const CUSTOMERS_COMMENT_CREATE_COMMAND_ID = 'customers.comments.create'

/** A claim older than this is treated as abandoned (crashed worker) and may be taken again. */
export const SUBJECT_NOTE_CLAIM_TTL_MS = 5 * 60 * 1000

const NOTE_BODY_MAX_LENGTH = 8000
const COLLECTED_MAX_ENTRIES = 12
const COLLECTED_VALUE_MAX_LENGTH = 200

type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string

export type SubjectNoteFacts = {
  conversationId: string
  agentName: string | null
  resolution: PostCallResolution
  endingReason: string | null
  durationSec: number | null
}

export type SubjectNoteResult =
  | { status: 'written'; commentId: string }
  | { status: 'skipped'; reason: 'disabled' | 'no_customer_subject' | 'customers_unavailable' | 'already_written' | 'claimed' }
  | { status: 'failed' }

export function conversationDetailPath(conversationId: string): string {
  return `/backend/elevenlabs/conversations/${encodeURIComponent(conversationId)}`
}

function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_[\]<>#|])/g, '\\$1')
}

function singleLine(value: string, max: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed
}

function formatCollectedValue(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value.trim() ? singleLine(value, COLLECTED_VALUE_MAX_LENGTH) : null
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return singleLine(JSON.stringify(value), COLLECTED_VALUE_MAX_LENGTH)
  } catch {
    return null
  }
}

export function formatNoteDuration(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

/** Data-collection items worth showing on the timeline: scalar or short values, the outcome item excluded. */
export function collectedHighlights(collected: Record<string, unknown>): Array<{ key: string; value: string }> {
  const highlights: Array<{ key: string; value: string }> = []
  for (const [key, raw] of Object.entries(collected)) {
    if (key === 'outcome') continue
    const value = formatCollectedValue(raw)
    if (value === null) continue
    highlights.push({ key, value })
    if (highlights.length >= COLLECTED_MAX_ENTRIES) break
  }
  return highlights
}

/** Markdown body of the timeline note (customer notes render markdown). Values from the call are escaped. */
export function buildSubjectNoteBody(facts: SubjectNoteFacts, translate: Translate): string {
  const { resolution } = facts
  const outcome = escapeMarkdown(resolution.outcome)
  const title = facts.agentName
    ? translate('elevenlabs.subjectNote.titleWithAgent', 'Voice call with {agent}', { agent: escapeMarkdown(singleLine(facts.agentName, 200)) })
    : translate('elevenlabs.subjectNote.title', 'Voice call')
  const lines: string[] = [`**${title}**`, '']
  lines.push(`- ${translate('elevenlabs.subjectNote.outcome', 'Outcome')}: ${outcome}`)
  const duration = formatNoteDuration(facts.durationSec)
  if (duration) lines.push(`- ${translate('elevenlabs.subjectNote.duration', 'Duration')}: ${duration}`)
  if (facts.endingReason) {
    lines.push(`- ${translate('elevenlabs.subjectNote.endingReason', 'Ending reason')}: ${escapeMarkdown(singleLine(facts.endingReason, 200))}`)
  }
  if (resolution.kind === 'completed' && resolution.summary?.trim()) {
    lines.push('', `**${translate('elevenlabs.subjectNote.summary', 'Summary')}**`, '')
    for (const paragraph of resolution.summary.trim().split(/\n+/)) {
      if (paragraph.trim()) lines.push(`> ${escapeMarkdown(paragraph.trim())}`)
    }
  }
  const highlights = resolution.kind === 'completed' ? collectedHighlights(resolution.collected) : []
  if (highlights.length > 0) {
    lines.push('', `**${translate('elevenlabs.subjectNote.collected', 'Collected data')}**`, '')
    for (const { key, value } of highlights) lines.push(`- ${escapeMarkdown(key)}: ${escapeMarkdown(value)}`)
  }
  const link = `[${translate('elevenlabs.subjectNote.openConversation', 'Open conversation and transcript')}](${conversationDetailPath(facts.conversationId)})`
  const body = lines.join('\n')
  const budget = NOTE_BODY_MAX_LENGTH - link.length - 2
  return `${body.length > budget ? `${body.slice(0, budget - 1)}…` : body}\n\n${link}`
}

export type SubjectNoteDeps = {
  em: EntityManager
  commandBus: CommandBus
  hasCommand?: (commandId: string) => boolean
  now?: () => Date
}

/**
 * Writes the call summary note on the conversation subject's customer timeline once per conversation.
 * `customers` is an optional peer: the note goes through its `customers.comments.create` command (no
 * import, no ORM relation) and is skipped when that command is not registered. A conditional claim on
 * the conversation row (`subject_note_claimed_at`, then `subject_note_id`) keeps the post-call webhook
 * and the fallback fetch from both writing it; a failed write releases the claim so a retry can try again.
 * A failed note write is logged and reported, never thrown: the note is a side effect of finalization. Only a
 * failing claim query propagates, so the (idempotent) post-call job retries.
 */
export async function writeConversationSubjectNote(
  deps: SubjectNoteDeps,
  ctx: CommandRuntimeContext,
  params: {
    conversation: Pick<ElevenLabsConversation, 'id' | 'tenantId' | 'organizationId' | 'subjectEntityType' | 'subjectId'>
    writeSubjectNote: boolean
    facts: Omit<SubjectNoteFacts, 'conversationId'>
  },
): Promise<SubjectNoteResult> {
  const { conversation } = params
  if (!params.writeSubjectNote) return { status: 'skipped', reason: 'disabled' }
  if (!conversation.subjectId || !customerSubjectKind(conversation.subjectEntityType)) {
    return { status: 'skipped', reason: 'no_customer_subject' }
  }
  const hasCommand = deps.hasCommand ?? ((commandId: string) => commandRegistry.has(commandId))
  if (!hasCommand(CUSTOMERS_COMMENT_CREATE_COMMAND_ID)) return { status: 'skipped', reason: 'customers_unavailable' }

  const scope = { id: conversation.id, tenantId: conversation.tenantId, organizationId: conversation.organizationId }
  const claimedAt = (deps.now ?? (() => new Date()))()
  const staleBefore = new Date(claimedAt.getTime() - SUBJECT_NOTE_CLAIM_TTL_MS)
  const claimed = await deps.em.nativeUpdate(
    ElevenLabsConversation,
    {
      ...scope,
      subjectNoteId: null,
      $or: [{ subjectNoteClaimedAt: null }, { subjectNoteClaimedAt: { $lt: staleBefore } }],
    },
    { subjectNoteClaimedAt: claimedAt },
  )
  if (claimed === 0) {
    const current = await findOneWithDecryption(deps.em, ElevenLabsConversation, scope, { fields: ['id', 'subjectNoteId'] }, {
      tenantId: conversation.tenantId,
      organizationId: conversation.organizationId,
    })
    return { status: 'skipped', reason: current?.subjectNoteId ? 'already_written' : 'claimed' }
  }

  try {
    const { translate } = await resolveTranslations()
    const body = buildSubjectNoteBody({ ...params.facts, conversationId: conversation.id }, translate)
    const { result } = await deps.commandBus.execute<Record<string, unknown>, { commentId: string }>(
      CUSTOMERS_COMMENT_CREATE_COMMAND_ID,
      {
        input: {
          tenantId: conversation.tenantId,
          organizationId: conversation.organizationId,
          entityId: conversation.subjectId,
          body,
        },
        ctx,
      },
    )
    await deps.em.nativeUpdate(ElevenLabsConversation, { ...scope, subjectNoteClaimedAt: claimedAt }, { subjectNoteId: result.commentId })
    return { status: 'written', commentId: result.commentId }
  } catch (error) {
    logger.warn('subject note could not be written', { conversationId: conversation.id, err: error instanceof Error ? error.message : String(error) })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.subject_note_failed' })
    try {
      await deps.em.nativeUpdate(ElevenLabsConversation, { ...scope, subjectNoteClaimedAt: claimedAt }, { subjectNoteClaimedAt: null })
    } catch (releaseError) {
      logger.warn('subject note claim release failed; it expires on its own', {
        conversationId: conversation.id,
        err: releaseError instanceof Error ? releaseError.message : String(releaseError),
      })
    }
    return { status: 'failed' }
  }
}
