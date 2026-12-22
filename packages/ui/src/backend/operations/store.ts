"use client"
import * as React from 'react'
import type { OperationMetadataPayload } from '@open-mercato/shared/lib/commands/operationMetadata'
import { getCurrentOrganizationScope, readRequestOrganizationScope } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { workspaceStorageKey } from '../utils/workspaceStorage'

export type OperationEntry = OperationMetadataPayload & {
  receivedAt: number
  bulkUndoTokens?: string[]
  bulkCount?: number
}

export type UndoneEntry = OperationEntry & {
  undoneAt: number
}

type OperationStoreState = {
  stack: OperationEntry[]
  undone: UndoneEntry[]
  refusedUndoTokens: string[]
}

const DEFAULT_STATE: OperationStoreState = { stack: [], undone: [], refusedUndoTokens: [] }

const STORAGE_NAMESPACE = 'last-operations:v1'
const STACK_LIMIT = 20
const LAST_OPERATION_TTL_MS = 60_000
const DEFAULT_LAST_OPERATION_AUTO_DISMISS_MS = 10_000

function resolveAutoDismissMs(raw: string | undefined): number {
  if (raw == null || raw === '') return DEFAULT_LAST_OPERATION_AUTO_DISMISS_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_LAST_OPERATION_AUTO_DISMISS_MS
  }
  return Math.floor(parsed)
}

const LAST_OPERATION_AUTO_DISMISS_MS = resolveAutoDismissMs(
  process.env.NEXT_PUBLIC_OM_UNDO_BANNER_TIMEOUT_MS,
)
const STACK_RETENTION_MS = 10 * 60_000

let internalState: OperationStoreState = DEFAULT_STATE
let storageKey: string | null = null

let operationUserId: string | null = null
let pending: { key: string; stack: OperationEntry[] } | null = null

export function getOperationStorageKey() {
  if (storageKey || !operationUserId) return storageKey
  const scope = readRequestOrganizationScope()
  return scope ? workspaceStorageKey(STORAGE_NAMESPACE, operationUserId, scope) : null
}

export function useOperationStorageKey() {
  return React.useSyncExternalStore(subscribe, getOperationStorageKey, () => null)
}

export function setOperationOwner(userId: string | null, scope = getCurrentOrganizationScope()) {
  if (typeof window === 'undefined') return
  const nextKey = workspaceStorageKey(STORAGE_NAMESPACE, userId, scope)
  if (nextKey && nextKey === storageKey) return
  operationUserId = userId
  storageKey = nextKey
  internalState = nextKey ? loadState(nextKey) : DEFAULT_STATE
  const early = pending
  pending = null
  if (early && early.key === nextKey) {
    updateState((prev) => ({ ...prev, stack: [...prev.stack, ...early.stack], undone: [] }))
    return
  }
  emit()
}

const emitter = new EventTarget()

function now() {
  return typeof performance !== 'undefined' && performance.now
    ? Math.round(performance.timeOrigin + performance.now())
    : Date.now()
}

function loadState(key: string): OperationStoreState {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return DEFAULT_STATE
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return DEFAULT_STATE
    const stack = Array.isArray(parsed.stack) ? parsed.stack.filter(isValidEntry).map(hydrateEntry) : []
    const undone = Array.isArray(parsed.undone)
      ? parsed.undone.filter(isValidEntry).map((raw: unknown) => {
          const hydrated = hydrateEntry(raw)
          const candidate = raw as { undoneAt?: unknown }
          const undoneAt = typeof candidate.undoneAt === 'number' ? candidate.undoneAt : now()
          return { ...hydrated, undoneAt }
        })
      : []
    const refusedUndoTokens = Array.isArray(parsed.refusedUndoTokens)
      ? parsed.refusedUndoTokens.filter((token: unknown): token is string => typeof token === 'string').slice(-STACK_LIMIT)
      : []
    return pruneState({ stack, undone, refusedUndoTokens })
  } catch {
    return DEFAULT_STATE
  }
}

function isValidEntry(entry: unknown): entry is OperationEntry {
  if (entry == null || typeof entry !== 'object') return false
  const candidate = entry as Record<string, unknown>
  return (
    typeof candidate.id === 'string'
    && typeof candidate.undoToken === 'string'
    && typeof candidate.commandId === 'string'
    && typeof candidate.receivedAt === 'number'
    && typeof candidate.executedAt === 'string'
  )
}

function hydrateEntry(entry: unknown): OperationEntry {
  const source = entry as Partial<OperationEntry> & Record<string, unknown>
  const bulkTokens = Array.isArray(source.bulkUndoTokens)
    ? source.bulkUndoTokens.filter((t): t is string => typeof t === 'string' && t.length > 0)
    : undefined
  const bulkCount = typeof source.bulkCount === 'number' && Number.isFinite(source.bulkCount)
    ? source.bulkCount
    : undefined
  return {
    id: String(source.id),
    undoToken: String(source.undoToken),
    commandId: String(source.commandId),
    actionLabel: typeof source.actionLabel === 'string' ? source.actionLabel : null,
    resourceKind: typeof source.resourceKind === 'string' ? source.resourceKind : null,
    resourceId: typeof source.resourceId === 'string' ? source.resourceId : null,
    executedAt: typeof source.executedAt === 'string' ? source.executedAt : new Date((source.receivedAt as number | undefined) || now()).toISOString(),
    receivedAt: typeof source.receivedAt === 'number' ? source.receivedAt : now(),
    ...(bulkTokens && bulkTokens.length > 0 ? { bulkUndoTokens: bulkTokens } : {}),
    ...(bulkCount && bulkCount > 0 ? { bulkCount } : {}),
  }
}

function persist(state: OperationStoreState, key = storageKey) {
  if (typeof window === 'undefined' || !key) return
  try {
    window.localStorage.setItem(key, JSON.stringify(state))
  } catch {
    // ignore storage quota errors
  }
}

function pruneState(state: OperationStoreState): OperationStoreState {
  const timestamp = now()
  const stack = state.stack
    .filter((entry, index, arr) => {
      // Deduplicate by id/undoToken keeping latest
      const duplicateIndex = arr.findIndex((candidate) => candidate.id === entry.id || candidate.undoToken === entry.undoToken)
      if (duplicateIndex !== index) return false
      return timestamp - entry.receivedAt <= STACK_RETENTION_MS
    })
    .sort((a, b) => a.receivedAt - b.receivedAt)
    .slice(-STACK_LIMIT)
  const undone = state.undone
    .filter((entry) => timestamp - entry.undoneAt <= STACK_RETENTION_MS)
    .sort((a, b) => a.undoneAt - b.undoneAt)
    .slice(-STACK_LIMIT)
  const next = { stack, undone, refusedUndoTokens: state.refusedUndoTokens }
  return next
}

function emit() {
  emitter.dispatchEvent(new Event('change'))
}

function updateState(updater: (prev: OperationStoreState) => OperationStoreState) {
  const next = pruneState(updater(internalState))
  internalState = next
  persist(next)
  emit()
}

function subscribe(listener: () => void) {
  const wrapped = () => listener()
  emitter.addEventListener('change', wrapped)
  return () => emitter.removeEventListener('change', wrapped)
}

function getClientSnapshot(): OperationStoreState {
  internalState = pruneState(internalState)
  return internalState
}

export function useOperationStore<T>(selector: (state: OperationStoreState) => T): T {
  return React.useSyncExternalStore(
    subscribe,
    () => selector(getClientSnapshot()),
    () => selector(DEFAULT_STATE),
  )
}

export function pushOperation(meta: OperationMetadataPayload) {
  if (typeof window === 'undefined') return
  const entry: OperationEntry = { ...meta, receivedAt: now() }
  if (!storageKey) {
    const key = getOperationStorageKey()
    if (!key) return
    const stack = pending?.key === key ? pending.stack : []
    pending = { key, stack: [...stack, entry].slice(-STACK_LIMIT) }
    return
  }
  updateState((prev) => {
    const stack = prev.stack.filter((item) => item.id !== entry.id && item.undoToken !== entry.undoToken)
    stack.push(entry)
    return { ...prev, stack, undone: [] }
  })
}

export function markUndoSuccess(undoTokens: string | string[]) {
  if (typeof window === 'undefined') return
  const tokenSet = new Set(Array.isArray(undoTokens) ? undoTokens : [undoTokens])
  if (tokenSet.size === 0) return
  const removed: OperationEntry[] = []
  updateState((prev) => {
    const nextStack: OperationEntry[] = []
    for (const entry of prev.stack) {
      const bulk = entry.bulkUndoTokens && entry.bulkUndoTokens.length > 0 ? entry.bulkUndoTokens : null
      if (!bulk) {
        if (tokenSet.has(entry.undoToken)) removed.push(entry)
        else nextStack.push(entry)
        continue
      }
      const consumed: string[] = []
      const remaining: string[] = []
      for (const token of bulk) {
        if (tokenSet.has(token)) consumed.push(token)
        else remaining.push(token)
      }
      if (consumed.length === 0) {
        nextStack.push(entry)
      } else if (remaining.length === 0) {
        removed.push(entry)
      } else {
        removed.push({ ...entry, bulkUndoTokens: consumed, bulkCount: consumed.length })
        nextStack.push({ ...entry, bulkUndoTokens: remaining, bulkCount: remaining.length })
      }
    }
    const undone = removed.length
      ? [...prev.undone, ...removed.map((entry) => ({ ...entry, undoneAt: now() }))]
      : prev.undone
    return { ...prev, stack: nextStack, undone }
  })
}

function removeUndoTokens(stack: OperationEntry[], tokens: ReadonlySet<string>): OperationEntry[] {
  const remainingStack: OperationEntry[] = []
  for (const entry of stack) {
    if (tokens.has(entry.undoToken)) continue
    const bulk = entry.bulkUndoTokens
    if (!bulk?.length) {
      remainingStack.push(entry)
      continue
    }
    const remaining = bulk.filter((token) => !tokens.has(token))
    if (remaining.length === bulk.length) {
      remainingStack.push(entry)
    } else if (remaining.length > 0) {
      remainingStack.push({ ...entry, bulkUndoTokens: remaining, bulkCount: remaining.length })
    }
  }
  return remainingStack
}

export function dismissOperation(undoTokens: string | string[], options: { includeEarlier?: boolean } = {}) {
  if (typeof window === 'undefined') return
  const tokens = new Set(Array.isArray(undoTokens) ? undoTokens : [undoTokens])
  if (tokens.size === 0) return
  updateState((prev) => {
    if (options.includeEarlier) {
      const boundary = prev.stack.findLastIndex((entry) => tokens.has(entry.undoToken))
      return { ...prev, stack: prev.stack.slice(boundary + 1) }
    }
    return { ...prev, stack: removeUndoTokens(prev.stack, tokens) }
  })
}

export function markUndoRefused(undoToken: string, operationOwner: string | null) {
  if (typeof window === 'undefined' || !operationOwner) return
  const retire = (prev: OperationStoreState): OperationStoreState => ({
    ...prev,
    stack: removeUndoTokens(prev.stack, new Set([undoToken])),
    refusedUndoTokens: [...prev.refusedUndoTokens.filter((token) => token !== undoToken), undoToken].slice(-STACK_LIMIT),
  })
  if (operationOwner === storageKey) {
    updateState(retire)
  } else {
    persist(pruneState(retire(loadState(operationOwner))), operationOwner)
  }
}

export function useRefusedUndoTokens(): string[] {
  return useOperationStore((state) => state.refusedUndoTokens)
}

export type CoalesceOptions = {
  commandId?: string
  actionLabel?: string | null
  resourceKind?: string | null
}

function generateBulkId(seed: string): string {
  const cryptoRef = typeof globalThis !== 'undefined' ? (globalThis as { crypto?: { randomUUID?: () => string } }).crypto : undefined
  if (cryptoRef && typeof cryptoRef.randomUUID === 'function') {
    return `bulk:${cryptoRef.randomUUID()}`
  }
  return `bulk:${seed}:${now()}`
}

export function coalesceLastOperations(count: number, options: CoalesceOptions = {}): void {
  if (typeof window === 'undefined' || count <= 1) return
  updateState((prev) => {
    if (prev.stack.length < count) return prev
    const tail = prev.stack.slice(-count)
    if (options.commandId && !tail.every((entry) => entry.commandId === options.commandId)) {
      return prev
    }
    const head = prev.stack.slice(0, prev.stack.length - count)
    const last = tail[tail.length - 1]
    const tokens = tail.map((entry) => entry.undoToken)
    const bulkId = generateBulkId(last.id)
    const synthetic: OperationEntry = {
      ...last,
      id: bulkId,
      undoToken: bulkId,
      actionLabel: options.actionLabel ?? last.actionLabel,
      resourceKind: options.resourceKind ?? last.resourceKind,
      resourceId: null,
      bulkUndoTokens: tokens,
      bulkCount: tail.length,
      receivedAt: now(),
    }
    return { ...prev, stack: [...head, synthetic] }
  })
}

export function markRedoConsumed(logId: string) {
  if (typeof window === 'undefined') return
  updateState((prev) => ({
    ...prev,
    undone: prev.undone.filter((entry) => entry.id !== logId),
  }))
}

export function getLastOperation(): OperationEntry | null {
  return getLastOperationFromState(getClientSnapshot())
}

export function useLastOperation(): OperationEntry | null {
  return useOperationStore(getLastOperationFromState)
}

function getLastOperationFromState(state: OperationStoreState): OperationEntry | null {
  if (!storageKey || !state.stack.length) return null
  const last = state.stack[state.stack.length - 1]
  const timestamp = now()
  const executedAt = Date.parse(last.executedAt)
  const cutoff = timestamp - LAST_OPERATION_TTL_MS
  if (Number.isFinite(executedAt)) {
    return executedAt >= cutoff ? last : null
  }
  return last.receivedAt >= cutoff ? last : null
}

export function useRedoCandidate(): UndoneEntry | null {
  return useOperationStore((state) => (storageKey && state.undone.length ? state.undone[state.undone.length - 1] : null))
}

export function hasRedoCandidate(logId: string): boolean {
  const state = getClientSnapshot()
  if (!storageKey || !state.undone.length) return false
  const top = state.undone[state.undone.length - 1]
  return top.id === logId
}

export function clearAllOperations() {
  if (typeof window === 'undefined') return
  pending = null
  internalState = DEFAULT_STATE
  persist(internalState)
  emit()
}

export const operationStackConstants = {
  LAST_OPERATION_TTL_MS,
  LAST_OPERATION_AUTO_DISMISS_MS,
  STACK_RETENTION_MS,
}
