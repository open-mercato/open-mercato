"use client"

import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { VersionHistoryEntry } from './types'

function fallbackLabel(kind: string): string {
  const segment = kind.split('.').pop() ?? kind
  return segment.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
}

function lowercaseInitial(value: string): string {
  if (!value) return value
  return value.charAt(0).toLowerCase() + value.slice(1)
}

function isAsciiAlnumCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
  )
}

function toCamelSegment(segment: string): string {
  let result = ''
  let index = 0
  while (index < segment.length) {
    const ch = segment[index]
    if (ch === '-' || ch === '_') {
      let runEnd = index + 1
      while (runEnd < segment.length && (segment[runEnd] === '-' || segment[runEnd] === '_')) {
        runEnd += 1
      }
      if (runEnd < segment.length && isAsciiAlnumCode(segment.charCodeAt(runEnd))) {
        result += segment[runEnd].toUpperCase()
        index = runEnd + 1
      } else {
        result += segment.slice(index, runEnd)
        index = runEnd
      }
    } else {
      result += ch
      index += 1
    }
  }
  return result
}

function deriveCommandAuditKeys(commandId: string): string[] {
  const trimmed = commandId.trim()
  if (!trimmed) return []
  const parts = trimmed.split('.').filter(Boolean)
  const candidates: string[] = []
  const pushUnique = (key: string) => {
    if (key && !candidates.includes(key)) candidates.push(key)
  }
  if (parts.length >= 2) {
    const [mod, ...rest] = parts
    pushUnique(`${mod}.audit.${rest.join('.')}`)
    pushUnique(`${mod}.audit.${rest.map(toCamelSegment).join('.')}`)
    if (parts.length >= 3 && parts[1] === parts[0]) {
      const tail = parts.slice(2)
      pushUnique(`${mod}.audit.${tail.join('.')}`)
      pushUnique(`${mod}.audit.${tail.map(toCamelSegment).join('.')}`)
    }
  }
  pushUnique(trimmed)
  return candidates
}

function resolveBaseActionLabel(entry: VersionHistoryEntry, t: TranslateFn): string {
  const rawLabel = typeof entry.actionLabel === 'string' ? entry.actionLabel.trim() : ''
  const commandId = typeof entry.commandId === 'string' ? entry.commandId.trim() : ''
  if (rawLabel) {
    const translated = t(rawLabel, rawLabel)
    if (translated && translated !== rawLabel) return translated
  }
  if ((!rawLabel || rawLabel === commandId) && commandId) {
    for (const candidate of deriveCommandAuditKeys(commandId)) {
      const translated = t(candidate, candidate)
      if (translated && translated !== candidate) return translated
    }
  }
  return rawLabel || commandId
}

function resolveHistoryAction(entry: VersionHistoryEntry): string | null {
  const historyAction = entry.context?.historyAction
  return typeof historyAction === 'string' ? historyAction : null
}

export function humanizeResourceKind(kind: string | null, t: TranslateFn): string {
  if (!kind) return ''
  return t(`audit_logs.resource_kind.${kind}`, fallbackLabel(kind))
}

export function getVersionHistoryActionLabel(entry: VersionHistoryEntry, t: TranslateFn): string {
  const baseAction = resolveBaseActionLabel(entry, t)
  const actionParam = lowercaseInitial(baseAction)
  switch (resolveHistoryAction(entry)) {
    case 'undo':
      return t('audit_logs.version_history.action.undo', 'Undo {action}', { action: actionParam })
    case 'redo':
      return t('audit_logs.version_history.action.redo', 'Redo {action}', { action: actionParam })
    default:
      return baseAction
  }
}

export function getVersionHistoryStatusLabel(state: string, t: TranslateFn) {
  switch (state) {
    case 'done':
      return t('audit_logs.version_history.status.done', 'Done')
    case 'undone':
      return t('audit_logs.version_history.status.undone', 'Undone')
    case 'redone':
      return t('audit_logs.version_history.status.redone', 'Redone')
    case 'failed':
      return t('audit_logs.version_history.status.failed', 'Failed')
    default:
      return state || t('audit_logs.common.none')
  }
}
