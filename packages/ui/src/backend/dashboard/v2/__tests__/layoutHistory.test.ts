import type { DashboardLayoutItem } from '@open-mercato/shared/modules/dashboard/widgets'
import {
  LAYOUT_HISTORY_LIMIT,
  emptyLayoutHistory,
  pushLayoutHistory,
  redoLayoutHistory,
  undoLayoutHistory,
} from '../layoutHistory'

function item(id: string, order = 0): DashboardLayoutItem {
  return { id, widgetId: `widget.${id}`, order, priority: order, size: 'md', settings: null }
}

describe('layoutHistory', () => {
  it('undo returns the last snapshot and moves the current items to future', () => {
    const base = [item('a')]
    const next = [item('a'), item('b', 1)]
    const history = pushLayoutHistory(emptyLayoutHistory(), base)

    const undone = undoLayoutHistory(history, next)
    expect(undone).not.toBeNull()
    expect(undone!.items).toBe(base)
    expect(undone!.history.past).toHaveLength(0)
    expect(undone!.history.future).toEqual([next])
  })

  it('redo restores the undone snapshot', () => {
    const base = [item('a')]
    const next = [item('a'), item('b', 1)]
    const undone = undoLayoutHistory(pushLayoutHistory(emptyLayoutHistory(), base), next)!

    const redone = redoLayoutHistory(undone.history, undone.items)
    expect(redone).not.toBeNull()
    expect(redone!.items).toBe(next)
    expect(redone!.history.past).toEqual([base])
    expect(redone!.history.future).toHaveLength(0)
  })

  it('returns null when there is nothing to undo or redo', () => {
    expect(undoLayoutHistory(emptyLayoutHistory(), [item('a')])).toBeNull()
    expect(redoLayoutHistory(emptyLayoutHistory(), [item('a')])).toBeNull()
  })

  it('a new push clears the redo stack', () => {
    const base = [item('a')]
    const next = [item('a'), item('b', 1)]
    const undone = undoLayoutHistory(pushLayoutHistory(emptyLayoutHistory(), base), next)!
    expect(undone.history.future).toHaveLength(1)

    const pushed = pushLayoutHistory(undone.history, undone.items)
    expect(pushed.future).toHaveLength(0)
    expect(pushed.past).toEqual([base])
  })

  it('caps the undo stack at the history limit, dropping the oldest snapshot', () => {
    let history = emptyLayoutHistory()
    for (let index = 0; index < LAYOUT_HISTORY_LIMIT + 5; index += 1) {
      history = pushLayoutHistory(history, [item(`step-${index}`)])
    }
    expect(history.past).toHaveLength(LAYOUT_HISTORY_LIMIT)
    expect(history.past[0][0].id).toBe('step-5')
    expect(history.past[LAYOUT_HISTORY_LIMIT - 1][0].id).toBe(`step-${LAYOUT_HISTORY_LIMIT + 4}`)
  })
})
