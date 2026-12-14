/**
 * Pure helpers for the dashboard 12-column grid (spec F16). Tiles carry
 * `x/y/w/h` in grid cells; moving or resizing one tile pushes any tile it
 * now overlaps down until nothing collides.
 */

export type GridRect = { x: number; y: number; w: number; h: number }

export type GridTile = GridRect & { id: string }

export type TileMinSize = { w: number; h: number }

export const MAX_TILE_HEIGHT = 96
export const DEFAULT_TILE_SIZE = { w: 4, h: 4 } as const
export const DEFAULT_TILE_MIN_SIZE: TileMinSize = { w: 1, h: 1 }
/** A chart cannot draw its axes and marks below 3 × 3 cells (reports review feedback round 2, #11). */
export const CHART_TILE_MIN_SIZE: TileMinSize = { w: 3, h: 3 }

export function clampRect(rect: GridRect, cols: number, minSize: TileMinSize = DEFAULT_TILE_MIN_SIZE): GridRect {
  const w = Math.min(Math.max(1, minSize.w, Math.round(rect.w)), cols)
  const h = Math.min(Math.max(1, minSize.h, Math.round(rect.h)), MAX_TILE_HEIGHT)
  const x = Math.min(Math.max(0, Math.round(rect.x)), cols - w)
  const y = Math.max(0, Math.round(rect.y))
  return { x, y, w, h }
}

export function rectsOverlap(a: GridRect, b: GridRect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/**
 * Put tile `id` at `rect` and push colliding tiles down. Tiles are resolved
 * top-to-bottom so the result is deterministic.
 */
export function placeTile<T extends GridTile>(
  tiles: readonly T[],
  id: string,
  rect: GridRect,
  cols: number,
  minSize: TileMinSize = DEFAULT_TILE_MIN_SIZE,
): T[] {
  const target = tiles.find((tile) => tile.id === id)
  if (!target) return [...tiles]
  const moved = { ...target, ...clampRect(rect, cols, minSize) }
  const placed: T[] = [moved]
  const others = tiles
    .filter((tile) => tile.id !== id)
    .map((tile) => ({ ...tile, ...clampRect(tile, cols) }))
    .sort((a, b) => a.y - b.y || a.x - b.x)
  for (const tile of others) {
    const next = { ...tile }
    let collision = placed.find((other) => rectsOverlap(other, next))
    while (collision) {
      next.y = collision.y + collision.h
      collision = placed.find((other) => rectsOverlap(other, next))
    }
    placed.push(next)
  }
  const byId = new Map(placed.map((tile) => [tile.id, tile]))
  return tiles.map((tile) => byId.get(tile.id) ?? tile)
}

/** First free top-left slot for a `w × h` tile, scanning row by row. */
export function findFreeSlot(tiles: readonly GridRect[], size: { w: number; h: number }, cols: number): GridRect {
  const w = Math.min(size.w, cols)
  const bottom = tiles.reduce((max, tile) => Math.max(max, tile.y + tile.h), 0)
  for (let y = 0; y <= bottom; y += 1) {
    for (let x = 0; x + w <= cols; x += 1) {
      const candidate = { x, y, w, h: size.h }
      if (!tiles.some((tile) => rectsOverlap(tile, candidate))) return candidate
    }
  }
  return { x: 0, y: bottom, w, h: size.h }
}

/** Convert a pointer delta in pixels into whole grid cells. */
export function pixelDeltaToCells(
  delta: { x: number; y: number },
  metrics: { colWidth: number; rowHeight: number; gap: number },
): { dx: number; dy: number } {
  const colStep = metrics.colWidth + metrics.gap
  const rowStep = metrics.rowHeight + metrics.gap
  return {
    dx: colStep > 0 ? Math.round(delta.x / colStep) : 0,
    dy: rowStep > 0 ? Math.round(delta.y / rowStep) : 0,
  }
}

/** Number of grid rows the layout occupies. */
export function gridRowCount(tiles: readonly GridRect[]): number {
  return tiles.reduce((max, tile) => Math.max(max, tile.y + tile.h), 0)
}

/**
 * Target rect for an arrow key on a focused tile: plain arrows move by one
 * cell, `resize` (Shift) grows / shrinks width and height. `null` for other
 * keys or when the rect would not change.
 */
export function keyboardRect(
  tile: GridRect,
  key: string,
  resize: boolean,
  cols: number,
  minSize: TileMinSize = DEFAULT_TILE_MIN_SIZE,
): GridRect | null {
  const delta = key === 'ArrowUp' ? { dx: 0, dy: -1 } : key === 'ArrowDown' ? { dx: 0, dy: 1 } : key === 'ArrowLeft' ? { dx: -1, dy: 0 } : key === 'ArrowRight' ? { dx: 1, dy: 0 } : null
  if (!delta) return null
  const next = clampRect(
    resize ? { x: tile.x, y: tile.y, w: tile.w + delta.dx, h: tile.h + delta.dy } : { x: tile.x + delta.dx, y: tile.y + delta.dy, w: tile.w, h: tile.h },
    cols,
    minSize,
  )
  return next.x === tile.x && next.y === tile.y && next.w === tile.w && next.h === tile.h ? null : next
}

export type DragKind = 'move' | 'resize'

/**
 * Target rect of a tile being moved or resized by a pointer delta. The tile
 * itself keeps its committed rect while dragging; this rect only drives the
 * placeholder outline, and `commitDrag` applies it on drop.
 */
export function dragTargetRect(
  tile: GridRect,
  kind: DragKind,
  delta: { x: number; y: number },
  metrics: { colWidth: number; rowHeight: number; gap: number },
  cols: number,
  minSize: TileMinSize = DEFAULT_TILE_MIN_SIZE,
): GridRect {
  const { dx, dy } = pixelDeltaToCells(delta, metrics)
  const rect = kind === 'move'
    ? { x: tile.x + dx, y: tile.y + dy, w: tile.w, h: tile.h }
    : { x: tile.x, y: tile.y, w: tile.w + dx, h: tile.h + dy }
  return clampRect(rect, cols, kind === 'move' ? { w: Math.min(minSize.w, tile.w), h: Math.min(minSize.h, tile.h) } : minSize)
}

/**
 * Layout after dropping a dragged tile at `target`: `null` when nothing
 * changed (a click on the handle, or a drop on the starting cells), so the
 * caller neither marks the dashboard dirty nor re-renders tile content.
 */
export function commitDrag<T extends GridTile>(
  tiles: readonly T[],
  id: string,
  target: GridRect,
  cols: number,
  minSize: TileMinSize = DEFAULT_TILE_MIN_SIZE,
): T[] | null {
  const tile = tiles.find((candidate) => candidate.id === id)
  if (!tile) return null
  if (tile.x === target.x && tile.y === target.y && tile.w === target.w && tile.h === target.h) return null
  return placeTile(tiles, id, target, cols, minSize)
}

/** Widths (px) below which an embedded dashboard (home widget, record page) uses a smaller breakpoint layout. */
export const EMBED_BREAKPOINT_MIN_WIDTH = { md: 480, lg: 960 } as const

export function embeddedBreakpointForWidth(width: number): 'lg' | 'md' | 'sm' {
  if (width > 0 && width < EMBED_BREAKPOINT_MIN_WIDTH.md) return 'sm'
  if (width > 0 && width < EMBED_BREAKPOINT_MIN_WIDTH.lg) return 'md'
  return 'lg'
}

/**
 * DS text size for a headline value (metric, gauge, summary) by the tile body
 * height in px: small tiles get `text-sm`, tall ones `text-3xl`. `fallback`
 * applies before the body is measured.
 */
export function valueTextClassForHeight(height: number, fallback = 'text-3xl'): string {
  if (!(height > 0)) return fallback
  if (height < 56) return 'text-sm'
  if (height < 80) return 'text-base'
  if (height < 110) return 'text-xl'
  if (height < 150) return 'text-2xl'
  return 'text-3xl'
}
