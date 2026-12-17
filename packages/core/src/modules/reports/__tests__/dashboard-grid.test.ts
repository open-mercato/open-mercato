import {
  CHART_TILE_MIN_SIZE,
  clampRect,
  commitDrag,
  dragTargetRect,
  embeddedBreakpointForWidth,
  keyboardRect,
  valueTextClassForHeight,
  findFreeSlot,
  gridRowCount,
  pixelDeltaToCells,
  placeTile,
  rectsOverlap,
} from '../backend/reports/dashboards/[id]/grid'

describe('dashboard grid helpers', () => {
  it('clamps a rect into the grid', () => {
    expect(clampRect({ x: 10, y: -2, w: 6, h: 0 }, 12)).toEqual({ x: 6, y: 0, w: 6, h: 1 })
    expect(clampRect({ x: 0, y: 0, w: 20, h: 4 }, 12)).toEqual({ x: 0, y: 0, w: 12, h: 4 })
  })

  it('detects overlap only when cells are shared', () => {
    expect(rectsOverlap({ x: 0, y: 0, w: 4, h: 4 }, { x: 4, y: 0, w: 4, h: 4 })).toBe(false)
    expect(rectsOverlap({ x: 0, y: 0, w: 4, h: 4 }, { x: 3, y: 3, w: 2, h: 2 })).toBe(true)
  })

  it('pushes colliding tiles down when a tile moves onto them', () => {
    const tiles = [
      { id: 'a', x: 0, y: 0, w: 6, h: 4 },
      { id: 'b', x: 6, y: 0, w: 6, h: 4 },
      { id: 'c', x: 6, y: 4, w: 6, h: 2 },
    ]
    const next = placeTile(tiles, 'a', { x: 6, y: 0, w: 6, h: 4 }, 12)
    expect(next.find((tile) => tile.id === 'a')).toMatchObject({ x: 6, y: 0 })
    expect(next.find((tile) => tile.id === 'b')).toMatchObject({ x: 6, y: 4 })
    expect(next.find((tile) => tile.id === 'c')).toMatchObject({ x: 6, y: 8 })
    for (const tile of next) {
      for (const other of next) {
        if (tile.id !== other.id) expect(rectsOverlap(tile, other)).toBe(false)
      }
    }
  })

  it('keeps tile order and leaves unknown ids untouched', () => {
    const tiles = [{ id: 'a', x: 0, y: 0, w: 4, h: 4 }]
    expect(placeTile(tiles, 'missing', { x: 1, y: 1, w: 1, h: 1 }, 12)).toEqual(tiles)
  })

  it('finds the first free slot for a new tile', () => {
    const tiles = [{ x: 0, y: 0, w: 8, h: 4 }]
    expect(findFreeSlot(tiles, { w: 4, h: 4 }, 12)).toEqual({ x: 8, y: 0, w: 4, h: 4 })
    expect(findFreeSlot([{ x: 0, y: 0, w: 12, h: 2 }], { w: 4, h: 4 }, 12)).toEqual({ x: 0, y: 2, w: 4, h: 4 })
  })

  it('converts a pixel delta into grid cells', () => {
    expect(pixelDeltaToCells({ x: 190, y: -95 }, { colWidth: 80, rowHeight: 80, gap: 8 })).toEqual({ dx: 2, dy: -1 })
  })

  it('counts occupied rows', () => {
    expect(gridRowCount([{ x: 0, y: 2, w: 1, h: 3 }, { x: 0, y: 0, w: 1, h: 1 }])).toBe(5)
  })
})

describe('dashboard grid drag commit (round 2, #10)', () => {
  const metrics = { colWidth: 60, rowHeight: 80, gap: 8 }
  const tiles = [
    { id: 'a', x: 0, y: 0, w: 4, h: 4 },
    { id: 'b', x: 4, y: 0, w: 4, h: 4 },
  ]

  it('computes the drop target from the pointer delta without touching other tiles', () => {
    expect(dragTargetRect(tiles[0], 'move', { x: 140, y: 90 }, metrics, 12)).toEqual({ x: 2, y: 1, w: 4, h: 4 })
    expect(dragTargetRect(tiles[0], 'resize', { x: 68, y: -500 }, metrics, 12)).toEqual({ x: 0, y: 0, w: 5, h: 1 })
    expect(tiles[1]).toEqual({ id: 'b', x: 4, y: 0, w: 4, h: 4 })
  })

  it('keeps chart tiles at least 3x3 while resizing, and a move never enlarges a tile', () => {
    expect(dragTargetRect(tiles[0], 'resize', { x: -500, y: -500 }, metrics, 12, CHART_TILE_MIN_SIZE)).toEqual({ x: 0, y: 0, w: 3, h: 3 })
    const small = { x: 0, y: 0, w: 2, h: 2 }
    expect(dragTargetRect(small, 'move', { x: 68, y: 0 }, metrics, 12, CHART_TILE_MIN_SIZE)).toEqual({ x: 1, y: 0, w: 2, h: 2 })
    expect(keyboardRect({ x: 0, y: 0, w: 3, h: 3 }, 'ArrowLeft', true, 12, CHART_TILE_MIN_SIZE)).toBeNull()
    expect(clampRect({ x: 0, y: 0, w: 1, h: 1 }, 12, CHART_TILE_MIN_SIZE)).toEqual({ x: 0, y: 0, w: 3, h: 3 })
  })

  it('commits the layout only on a real change and pushes colliding tiles down', () => {
    expect(commitDrag(tiles, 'a', { x: 0, y: 0, w: 4, h: 4 }, 12)).toBeNull()
    expect(commitDrag(tiles, 'missing', { x: 0, y: 0, w: 4, h: 4 }, 12)).toBeNull()
    expect(commitDrag(tiles, 'a', { x: 2, y: 0, w: 4, h: 4 }, 12)).toEqual([
      { id: 'a', x: 2, y: 0, w: 4, h: 4 },
      { id: 'b', x: 4, y: 4, w: 4, h: 4 },
    ])
  })
})

describe('embedded dashboard sizing (round 2, #14)', () => {
  it('picks the breakpoint layout by the measured width', () => {
    expect(embeddedBreakpointForWidth(0)).toBe('lg')
    expect(embeddedBreakpointForWidth(320)).toBe('sm')
    expect(embeddedBreakpointForWidth(700)).toBe('md')
    expect(embeddedBreakpointForWidth(1200)).toBe('lg')
  })

  it('scales headline values with the tile body height using DS text sizes', () => {
    expect(valueTextClassForHeight(0)).toBe('text-3xl')
    expect(valueTextClassForHeight(0, 'text-2xl')).toBe('text-2xl')
    expect(valueTextClassForHeight(40)).toBe('text-sm')
    expect(valueTextClassForHeight(70)).toBe('text-base')
    expect(valueTextClassForHeight(100)).toBe('text-xl')
    expect(valueTextClassForHeight(140)).toBe('text-2xl')
    expect(valueTextClassForHeight(300)).toBe('text-3xl')
  })
})
