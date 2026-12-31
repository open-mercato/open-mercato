/**
 * Breakpoint layouts for dashboards v2 (spec 5 §6). The `lg` layout is the
 * stored 12-column grid; `md` (6 columns) and `sm` (1 column) are stored only
 * when an editor changed them, otherwise they are derived by reflowing the
 * `lg` tiles in `(y, x)` reading order.
 */

export type DashboardBreakpoint = 'lg' | 'md' | 'sm'

export type LayoutRect = { id: string; x: number; y: number; w: number; h: number }

export const BREAKPOINT_COLS: Record<DashboardBreakpoint, number> = { lg: 12, md: 6, sm: 1 }

/** Container widths below which the smaller breakpoint applies. */
export const BREAKPOINT_MIN_WIDTH = { md: 640, lg: 1024 } as const

export function breakpointForWidth(width: number): DashboardBreakpoint {
  if (width > 0 && width < BREAKPOINT_MIN_WIDTH.md) return 'sm'
  if (width > 0 && width < BREAKPOINT_MIN_WIDTH.lg) return 'md'
  return 'lg'
}

/** Tiles in reading order: top to bottom, then left to right. */
export function readingOrder<T extends LayoutRect>(tiles: readonly T[]): T[] {
  return [...tiles].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id))
}

function overlaps(a: LayoutRect, b: LayoutRect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/**
 * Reflow tiles from `sourceCols` into `targetCols`: widths scale
 * proportionally (at least 1 column), heights stay, and tiles are packed in
 * reading order into the first free slot at or below the previous tile, so
 * the visual order of the source layout is preserved.
 */
export function reflowLayout(tiles: readonly LayoutRect[], targetCols: number, sourceCols = BREAKPOINT_COLS.lg): LayoutRect[] {
  const cols = Math.max(1, Math.floor(targetCols))
  const placed: LayoutRect[] = []
  let cursorY = 0
  for (const tile of readingOrder(tiles)) {
    const w = cols === 1 ? 1 : Math.min(cols, Math.max(1, Math.round((tile.w * cols) / Math.max(1, sourceCols))))
    const h = Math.max(1, tile.h)
    let slot: LayoutRect | null = null
    for (let y = cursorY; slot === null; y += 1) {
      for (let x = 0; x + w <= cols; x += 1) {
        const candidate = { id: tile.id, x, y, w, h }
        if (!placed.some((other) => overlaps(other, candidate))) {
          slot = candidate
          break
        }
      }
    }
    placed.push(slot)
    cursorY = slot.y
  }
  return placed
}

/**
 * Layout for a breakpoint: `lg` returns the tiles as stored; `md`/`sm` use the
 * stored breakpoint layout for tiles it covers and append tiles it does not
 * cover (added after the breakpoint was edited) by reflow below them.
 */
export function resolveBreakpointLayout(
  tiles: readonly LayoutRect[],
  breakpoint: DashboardBreakpoint,
  stored?: { md?: readonly LayoutRect[]; sm?: readonly LayoutRect[] } | null,
): LayoutRect[] {
  if (breakpoint === 'lg') return tiles.map(({ id, x, y, w, h }) => ({ id, x, y, w, h }))
  const cols = BREAKPOINT_COLS[breakpoint]
  const edited = stored?.[breakpoint]
  if (!edited?.length) return reflowLayout(tiles, cols)
  const tileIds = new Set(tiles.map((tile) => tile.id))
  const kept = edited
    .filter((rect) => tileIds.has(rect.id))
    .map((rect) => {
      const w = Math.min(cols, Math.max(1, rect.w))
      return { id: rect.id, x: Math.min(Math.max(0, rect.x), cols - w), y: Math.max(0, rect.y), w, h: Math.max(1, rect.h) }
    })
  const keptIds = new Set(kept.map((rect) => rect.id))
  const missing = tiles.filter((tile) => !keptIds.has(tile.id))
  if (!missing.length) return kept
  const bottom = kept.reduce((max, rect) => Math.max(max, rect.y + rect.h), 0)
  const appended = reflowLayout(missing, cols).map((rect) => ({ ...rect, y: rect.y + bottom }))
  return [...kept, ...appended]
}
