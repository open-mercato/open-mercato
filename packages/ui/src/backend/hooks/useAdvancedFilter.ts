"use client"
import * as React from 'react'
import type { AdvancedFilterState, FilterCondition, FilterFieldDef } from '@open-mercato/shared/lib/query/advanced-filter'
import { createEmptyCondition, getDefaultOperator, normalizeAdvancedFilterState } from '@open-mercato/shared/lib/query/advanced-filter'
import type { AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { treeReducer, type TreeAction } from '../filters/treeReducer'
import { validateTreeForApply, type ValidationError } from '../filters/filterValidation'

export type UseAdvancedFilterOptions = {
  fields: FilterFieldDef[]
  onChange?: (state: AdvancedFilterState) => void
}

export function useAdvancedFilter({ fields, onChange }: UseAdvancedFilterOptions) {
  const [state, setState] = React.useState<AdvancedFilterState>({
    logic: 'and',
    conditions: [],
  })

  const updateState = React.useCallback((next: AdvancedFilterState) => {
    const normalized = normalizeAdvancedFilterState(next)
    setState(normalized)
    onChange?.(normalized)
  }, [onChange])

  const addCondition = React.useCallback(() => {
    const newCondition = createEmptyCondition()
    if (fields.length > 0) {
      newCondition.field = fields[0].key
      newCondition.operator = getDefaultOperator(fields[0].type)
    }
    updateState({
      ...state,
      conditions: [...state.conditions, newCondition],
    })
  }, [fields, state, updateState])

  const removeCondition = React.useCallback((conditionId: string) => {
    updateState({
      ...state,
      conditions: state.conditions.filter((c) => c.id !== conditionId),
    })
  }, [state, updateState])

  const updateCondition = React.useCallback((conditionId: string, updates: Partial<FilterCondition>) => {
    updateState({
      ...state,
      conditions: state.conditions.map((c) =>
        c.id === conditionId ? { ...c, ...updates } : c,
      ),
    })
  }, [state, updateState])

  const toggleLogic = React.useCallback(() => {
    const nextLogic = state.logic === 'and' ? 'or' : 'and'
    updateState({
      logic: nextLogic,
      conditions: state.conditions.map((condition, index) => (
        index === 0 ? condition : { ...condition, join: nextLogic }
      )),
    })
  }, [state, updateState])

  const clearAll = React.useCallback(() => {
    updateState({ logic: 'and', conditions: [] })
  }, [updateState])

  const hasActiveConditions = state.conditions.some((c) => c.field && c.operator)

  return {
    state,
    setState: updateState,
    addCondition,
    removeCondition,
    updateCondition,
    toggleLogic,
    clearAll,
    hasActiveConditions,
  }
}

export type UseAdvancedFilterTreeArgs = {
  initial: AdvancedFilterTree
  fields: FilterFieldDef[]
  /**
   * Optional side-effect that fires whenever the tree is validated and applied
   * (debounced auto-apply, explicit `flush()`, `clear()`, or `replaceTree()`).
   * Use this for non-state effects such as resetting the page index when the
   * filter changes. State propagation should read `appliedTree` directly — the
   * hook is the single source of truth and the page MUST NOT keep a parallel
   * copy.
   */
  onApply?: (tree: AdvancedFilterTree) => void
  debounceMs?: number
}

export type UseAdvancedFilterTreeResult = {
  /** In-progress editor tree. Bound to the filter panel's `value` / `onChange`. */
  tree: AdvancedFilterTree
  /**
   * Last validated, applied tree. Bound to URL serialization, query requests,
   * active chips, and the filter-aware empty-state. Lags `tree` by `debounceMs`
   * while the user is typing in an editor; advances immediately on `flush()`,
   * `clear()`, and `replaceTree()`.
   */
  appliedTree: AdvancedFilterTree
  setTree: (t: AdvancedFilterTree) => void
  dispatch: (a: TreeAction) => void
  pendingErrors: ValidationError[]
  flush: () => void
  clear: () => void
  /**
   * Replace BOTH the editor and applied trees immediately, bypassing the
   * debounce. Use this for perspective restoration and saved-filter apply —
   * actions that semantically jump the filter to a new known-good state rather
   * than building it up via user edits.
   */
  replaceTree: (next: AdvancedFilterTree) => void
  hasActiveRules: boolean
}

/**
 * Tree-shaped advanced filter state with debounced auto-apply, validation gating,
 * and helpers for the CRM filter builder UI.
 *
 * **State ownership**: this hook is the single source of truth for the filter
 * tree. The host page MUST NOT keep a parallel `useState<AdvancedFilterTree>` —
 * read `appliedTree` for URL/query consumption and `tree` for the editor panel.
 *
 * - Debounced apply (default 400 ms) — fires only when the tree validates.
 *   `appliedTree` advances and the optional `onApply(tree)` callback fires.
 * - `pendingErrors` exposes the latest validation errors for inline UI rendering.
 * - `flush()` applies immediately if valid; `clear()` empties root children.
 * - `replaceTree(t)` jumps BOTH editor and applied trees (perspective restore).
 * - `hasActiveRules` mirrors `tree.root.children.length > 0`.
 */
export function useAdvancedFilterTree({
  initial,
  fields,
  onApply,
  debounceMs = 400,
}: UseAdvancedFilterTreeArgs): UseAdvancedFilterTreeResult {
  const [tree, setTreeState] = React.useState<AdvancedFilterTree>(initial)
  const [appliedTree, setAppliedTree] = React.useState<AdvancedFilterTree>(initial)
  const [pendingErrors, setPendingErrors] = React.useState<ValidationError[]>([])
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const treeRef = React.useRef<AdvancedFilterTree>(initial)
  const editVersionRef = React.useRef(0)
  const appliedVersionRef = React.useRef(0)
  const onApplyRef = React.useRef(onApply)
  const fieldsRef = React.useRef(fields)
  React.useEffect(() => { onApplyRef.current = onApply }, [onApply])
  React.useEffect(() => { fieldsRef.current = fields }, [fields])

  const cancelPendingTimer = React.useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const tryApply = React.useCallback((candidate: AdvancedFilterTree): boolean => {
    const result = validateTreeForApply(candidate, fieldsRef.current)
    if (result.ok) {
      setPendingErrors([])
      setAppliedTree(candidate)
      onApplyRef.current?.(candidate)
      return true
    }
    setPendingErrors(result.errors)
    return false
  }, [])

  const setTree = React.useCallback((next: AdvancedFilterTree) => {
    treeRef.current = next
    editVersionRef.current += 1
    setTreeState(next)
  }, [])

  React.useEffect(() => {
    if (appliedVersionRef.current === editVersionRef.current) {
      cancelPendingTimer()
      return
    }
    cancelPendingTimer()
    const scheduledVersion = editVersionRef.current
    const timer = setTimeout(() => {
      timerRef.current = null
      if (appliedVersionRef.current === editVersionRef.current) return
      if (editVersionRef.current !== scheduledVersion) return
      if (tryApply(treeRef.current)) {
        appliedVersionRef.current = scheduledVersion
      }
    }, debounceMs)
    timerRef.current = timer
    return () => {
      clearTimeout(timer)
      if (timerRef.current === timer) timerRef.current = null
    }
  }, [tree, debounceMs, tryApply, cancelPendingTimer])

  const dispatch = React.useCallback((action: TreeAction) => {
    setTreeState((prev) => {
      const next = treeReducer(prev, action)
      treeRef.current = next
      editVersionRef.current += 1
      return next
    })
  }, [])

  const flush = React.useCallback(() => {
    cancelPendingTimer()
    const currentVersion = editVersionRef.current
    if (tryApply(treeRef.current)) {
      appliedVersionRef.current = currentVersion
    }
  }, [cancelPendingTimer, tryApply])

  const clear = React.useCallback(() => {
    cancelPendingTimer()
    const emptied: AdvancedFilterTree = { root: { ...treeRef.current.root, children: [] } }
    treeRef.current = emptied
    editVersionRef.current += 1
    appliedVersionRef.current = editVersionRef.current
    setTreeState(emptied)
    setAppliedTree(emptied)
    setPendingErrors([])
    onApplyRef.current?.(emptied)
  }, [cancelPendingTimer])

  const replaceTree = React.useCallback((next: AdvancedFilterTree) => {
    cancelPendingTimer()
    treeRef.current = next
    editVersionRef.current += 1
    appliedVersionRef.current = editVersionRef.current
    setTreeState(next)
    setAppliedTree(next)
    setPendingErrors([])
    onApplyRef.current?.(next)
  }, [cancelPendingTimer])

  const hasActiveRules = tree.root.children.length > 0

  return { tree, appliedTree, setTree, dispatch, pendingErrors, flush, clear, replaceTree, hasActiveRules }
}
