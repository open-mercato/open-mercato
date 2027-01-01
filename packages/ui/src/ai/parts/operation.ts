import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { StatusBadgeVariant } from '../../primitives/status-badge'
import type {
  AiPendingActionCardAction,
  AiPendingActionCardFieldDiff,
  AiPendingActionCardOperation,
} from './types'

const KNOWN_OPERATIONS: ReadonlySet<string> = new Set([
  'create',
  'update',
  'delete',
  'transfer',
  'reindex',
  'accept',
  'transition',
  'execute',
])

function normalizeOperation(
  value: unknown,
  options: { allowAmbiguousVerbs?: boolean } = {},
): AiPendingActionCardOperation | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (KNOWN_OPERATIONS.has(normalized)) {
    return normalized as AiPendingActionCardOperation
  }
  if (normalized === 'remove' || normalized === 'destroy') return 'delete'
  if (normalized === 'add' || normalized === 'insert' || normalized === 'log') return 'create'
  if (options.allowAmbiguousVerbs && normalized === 'record') return 'create'
  if (
    normalized === 'edit' ||
    normalized === 'modify' ||
    normalized === 'patch' ||
    normalized === 'set' ||
    normalized === 'apply' ||
    normalized === 'stop'
  ) {
    return 'update'
  }
  if (normalized === 'move' || normalized === 'reassign') return 'transfer'
  if (normalized === 'approve') return 'accept'
  if (normalized === 'run' || normalized === 'start' || normalized === 'trigger') return 'execute'
  return null
}

function inferFromToolName(toolName: string | null | undefined): AiPendingActionCardOperation | null {
  if (typeof toolName !== 'string' || toolName.trim().length === 0) return null
  const trimmed = toolName.trim().toLowerCase()
  const dotIndex = trimmed.lastIndexOf('.')
  if (dotIndex >= 0) {
    const tokens = trimmed.slice(dotIndex + 1).split(/[_-]+/).filter(Boolean)
    if (tokens.length === 0) return null
    const candidate =
      (tokens[0] === 'bulk' || tokens[0] === 'batch') && tokens.length > 1
        ? tokens[1]
        : tokens[0]
    return normalizeOperation(candidate, { allowAmbiguousVerbs: true })
  }
  for (const token of trimmed.split(/[_-]+/).filter(Boolean)) {
    const match = normalizeOperation(token, { allowAmbiguousVerbs: false })
    if (match) return match
  }
  return null
}

function isNonEmptyValue(value: unknown): boolean {
  return value !== null && value !== undefined && value !== ''
}

function inferFromDiff(
  fieldDiff: ReadonlyArray<AiPendingActionCardFieldDiff> | null | undefined,
  records: AiPendingActionCardAction['records'] | null | undefined,
): AiPendingActionCardOperation {
  const rows = Array.isArray(records) && records.length > 0
    ? records.flatMap((record) => (Array.isArray(record.fieldDiff) ? record.fieldDiff : []))
    : Array.isArray(fieldDiff)
      ? fieldDiff
      : []
  const meaningful = rows.filter(
    (entry) =>
      isNonEmptyValue(entry.beforeDisplay ?? entry.before) ||
      isNonEmptyValue(entry.afterDisplay ?? entry.after),
  )
  if (meaningful.length === 0) return 'update'
  const allRemoved = meaningful.every(
    (entry) =>
      isNonEmptyValue(entry.beforeDisplay ?? entry.before) &&
      !isNonEmptyValue(entry.afterDisplay ?? entry.after),
  )
  if (allRemoved) return 'delete'
  const allAdded = meaningful.every(
    (entry) =>
      !isNonEmptyValue(entry.beforeDisplay ?? entry.before) &&
      isNonEmptyValue(entry.afterDisplay ?? entry.after),
  )
  if (allAdded) return 'create'
  return 'update'
}

export function resolveMutationCardOperation(
  action: Pick<AiPendingActionCardAction, 'operation' | 'toolName' | 'fieldDiff' | 'records'> | null | undefined,
): AiPendingActionCardOperation | null {
  if (!action) return null
  const explicit = normalizeOperation(action.operation, { allowAmbiguousVerbs: true })
  if (explicit) return explicit
  const fromTool = inferFromToolName(action.toolName)
  if (fromTool) return fromTool
  return inferFromDiff(action.fieldDiff, action.records)
}

export function mutationOperationBadgeVariant(
  operation: string | null | undefined,
): StatusBadgeVariant {
  switch (operation) {
    case 'delete':
      return 'error'
    case 'create':
      return 'success'
    case 'update':
      return 'warning'
    case 'transfer':
    case 'reindex':
    case 'accept':
    case 'transition':
    case 'execute':
      return 'info'
    default:
      return 'neutral'
  }
}

export function translateMutationOperation(
  t: TranslateFn,
  operation: string | null | undefined,
): string {
  switch (operation) {
    case 'create':
      return t('ai_assistant.chat.mutation_cards.operations.create', 'Create')
    case 'update':
      return t('ai_assistant.chat.mutation_cards.operations.update', 'Update')
    case 'delete':
      return t('ai_assistant.chat.mutation_cards.operations.delete', 'Delete')
    case 'transfer':
      return t('ai_assistant.chat.mutation_cards.operations.transfer', 'Transfer')
    case 'reindex':
      return t('ai_assistant.chat.mutation_cards.operations.reindex', 'Reindex')
    case 'accept':
      return t('ai_assistant.chat.mutation_cards.operations.accept', 'Accept')
    case 'transition':
      return t('ai_assistant.chat.mutation_cards.operations.transition', 'Transition')
    case 'execute':
      return t('ai_assistant.chat.mutation_cards.operations.execute', 'Execute')
    default:
      return operation ?? ''
  }
}
