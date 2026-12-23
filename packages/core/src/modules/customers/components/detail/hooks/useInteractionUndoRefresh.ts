'use client'

import * as React from 'react'
import {
  operationStackConstants,
  useOperationStore,
  type OperationEntry,
  type UndoneEntry,
} from '@open-mercato/ui/backend/operations/store'
import { runActivityRefresh, type ActivityRefreshHandler } from '../activityRefresh'

const INTERACTION_RESOURCE_KINDS = new Set(['customers.interaction', 'customers.activity'])

type UndoneInteraction = { id: string; commandId: string; undoneAt: number }
type LatestOperation = { id: string; commandId: string }
type StoreView = { undone: string; latest: string }

function selectUndoneInteractions(state: { undone: UndoneEntry[] }): string {
  const entries: UndoneInteraction[] = state.undone
    .filter((entry) => entry.resourceKind !== null && INTERACTION_RESOURCE_KINDS.has(entry.resourceKind))
    .map((entry) => ({ id: entry.id, commandId: entry.commandId, undoneAt: entry.undoneAt }))
  return JSON.stringify(entries)
}

function selectLatestOperation(state: { stack: OperationEntry[] }): string {
  const latest = state.stack[state.stack.length - 1]
  if (!latest) return ''
  const entry: LatestOperation = { id: latest.id, commandId: latest.commandId }
  return JSON.stringify(entry)
}

function parseUndone(signature: string): UndoneInteraction[] {
  return JSON.parse(signature) as UndoneInteraction[]
}

function parseLatest(signature: string): LatestOperation | null {
  return signature ? (JSON.parse(signature) as LatestOperation) : null
}

/**
 * An entry joins `undone` on undo. It leaves on redo, but also when any later operation
 * clears the redo history and when it ages out of the store, and those two leave the rows
 * on the server as they were. A redo replays the undone command, so the operation it
 * records carries that command id; an explicit redo without a recorded operation leaves
 * the latest operation unchanged while the entry is still within the store's window.
 */
function interactionRowsChanged(previous: StoreView, next: StoreView, timestamp: number): boolean {
  const previousUndone = parseUndone(previous.undone)
  const nextUndone = parseUndone(next.undone)
  const previousIds = new Set(previousUndone.map((entry) => entry.id))
  if (nextUndone.some((entry) => !previousIds.has(entry.id))) return true
  const nextIds = new Set(nextUndone.map((entry) => entry.id))
  const removed = previousUndone.filter((entry) => !nextIds.has(entry.id))
  if (removed.length === 0) return false
  const previousLatest = parseLatest(previous.latest)
  const nextLatest = parseLatest(next.latest)
  if ((previousLatest?.id ?? null) !== (nextLatest?.id ?? null)) {
    return nextLatest !== null && removed.some((entry) => entry.commandId === nextLatest.commandId)
  }
  return removed.some((entry) => timestamp - entry.undoneAt < operationStackConstants.STACK_RETENTION_MS)
}

/**
 * Reloads an activity timeline when an interaction operation is undone or redone.
 * The undo bar belongs to AppShell, so its click never reaches the timeline; the
 * operation store is the only signal the page gets. Clearing the redo history or an
 * entry ageing out of the store changes nothing on the server, so neither reloads.
 *
 * A detail page whose activity history mounts only on one tab passes its own record refresh
 * while that history is unmounted and `undefined` while it is mounted, so exactly one
 * listener reloads the record.
 */
export function useInteractionUndoRefresh(
  onRefresh: ActivityRefreshHandler | undefined,
  logContext = 'customers.interactionUndoRefresh',
): void {
  const undone = useOperationStore(selectUndoneInteractions)
  const latest = useOperationStore(selectLatestOperation)
  const seenRef = React.useRef<StoreView>({ undone, latest })

  React.useEffect(() => {
    const previous = seenRef.current
    if (previous.undone === undone && previous.latest === latest) return
    const next = { undone, latest }
    seenRef.current = next
    if (!interactionRowsChanged(previous, next, Date.now())) return
    void runActivityRefresh(onRefresh, logContext)
  }, [latest, logContext, onRefresh, undone])
}
