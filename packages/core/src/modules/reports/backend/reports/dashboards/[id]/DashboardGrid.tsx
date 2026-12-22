"use client"

import * as React from 'react'
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useSensor,
  useSensors,
  type DragMoveEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { GripVertical, MoveDiagonal2 } from 'lucide-react'
import { useElementSize } from './useElementSize'
import {
  DEFAULT_TILE_MIN_SIZE,
  commitDrag,
  dragTargetRect,
  gridRowCount,
  keyboardRect,
  placeTile,
  type DragKind,
  type GridRect,
  type GridTile,
  type TileMinSize,
} from './grid'

export type GridMetrics = { cols: number; rowHeight: number; gap: number }

type DashboardGridProps<T extends GridTile> = {
  tiles: readonly T[]
  grid: GridMetrics
  editing: boolean
  onLayoutChange: (tiles: T[]) => void
  renderTile: (tile: T, handles: { moveHandle: React.ReactNode }) => React.ReactNode
  /** Smallest size a tile may be resized to (chart tiles 3 × 3); 1 × 1 by default. */
  minSizeFor?: (tile: T) => TileMinSize
}

export { nextElementSize, useElementSize, useElementWidth, type ElementSize } from './useElementSize'

type DragPreview = { id: string; kind: DragKind; rect: GridRect }

/** Empty rows drawn below the layout in edit mode, so a tile can be dropped under the last one. */
const GUIDE_SPARE_ROWS = 2

/**
 * The grid cells behind the tiles in edit mode: faint while editing, stronger
 * while a tile is dragged, with the cells the dragged tile will take marked.
 */
function GridGuides({ cols, rows, active, target }: { cols: number; rows: number; active: boolean; target: GridRect | null }) {
  const cells: React.ReactNode[] = []
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const inTarget = target !== null && x >= target.x && x < target.x + target.w && y >= target.y && y < target.y + target.h
      cells.push(
        <div
          key={`${x}:${y}`}
          aria-hidden
          data-testid="dashboard-grid-guide"
          className={
            inTarget
              ? 'pointer-events-none rounded-md border-2 border-dashed border-primary/60 bg-primary/5'
              : active
                ? 'pointer-events-none rounded-md border border-dashed border-muted-foreground/40 bg-muted/40'
                : 'pointer-events-none rounded-md border border-dashed border-border bg-muted/20'
          }
          style={{ gridColumn: `${x + 1} / span 1`, gridRow: `${y + 1} / span 1` }}
        />,
      )
    }
  }
  return <>{cells}</>
}

function parseDragId(raw: string | number): { kind: DragKind; tileId: string } | null {
  const id = String(raw)
  if (id.startsWith('move:')) return { kind: 'move', tileId: id.slice(5) }
  if (id.startsWith('resize:')) return { kind: 'resize', tileId: id.slice(7) }
  return null
}

/**
 * Renders tiles at their `x/y/w/h` for the active breakpoint (`grid.cols`
 * columns: 12 desktop, 6 tablet, 1 phone). In edit mode the tile header
 * handle moves a tile and the corner handle resizes it. While dragging, every
 * tile keeps its committed rect and a placeholder outline (with its "w × h")
 * marks the target cells; the move or resize is committed on drop, when
 * colliding tiles are pushed down. Tile content is memoized per tile, so a
 * drag does not re-render it. In edit mode the empty grid cells are drawn
 * behind the tiles. With the move handle focused, arrow keys move the tile
 * and Shift + arrow keys resize it; with the resize handle focused, arrow keys
 * resize it (keyboard alternative to dragging).
 */
export function DashboardGrid<T extends GridTile>({ tiles, grid, editing, onLayoutChange, renderTile, minSizeFor }: DashboardGridProps<T>) {
  const [containerRef, containerSize] = useElementSize<HTMLDivElement>()
  const [preview, setPreviewState] = React.useState<DragPreview | null>(null)
  const previewRef = React.useRef<DragPreview | null>(null)
  const setPreview = React.useCallback((next: DragPreview | null) => {
    previewRef.current = next
    setPreviewState(next)
  }, [])
  const dragMetricsRef = React.useRef<{ colWidth: number; rowHeight: number; gap: number } | null>(null)

  const latest = React.useRef({ tiles, grid, onLayoutChange, minSizeFor })
  latest.current = { tiles, grid, onLayoutChange, minSizeFor }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor),
  )

  const minSizeOf = React.useCallback((tile: T): TileMinSize => latest.current.minSizeFor?.(tile) ?? DEFAULT_TILE_MIN_SIZE, [])

  const handleDragStart = React.useCallback((event: DragStartEvent) => {
    const parsed = parseDragId(event.active.id)
    if (!parsed) return
    const tile = latest.current.tiles.find((candidate) => candidate.id === parsed.tileId)
    if (!tile) return
    const { cols, gap, rowHeight } = latest.current.grid
    const colWidth = containerSize.width > 0 ? (containerSize.width - gap * (cols - 1)) / cols : 0
    dragMetricsRef.current = { colWidth, rowHeight, gap }
    setPreview({ id: tile.id, kind: parsed.kind, rect: { x: tile.x, y: tile.y, w: tile.w, h: tile.h } })
  }, [containerSize.width, setPreview])

  const handleDragMove = React.useCallback((event: DragMoveEvent) => {
    const parsed = parseDragId(event.active.id)
    const metrics = dragMetricsRef.current
    if (!parsed || !metrics) return
    const tile = latest.current.tiles.find((candidate) => candidate.id === parsed.tileId)
    if (!tile) return
    const rect = dragTargetRect(tile, parsed.kind, event.delta, metrics, latest.current.grid.cols, minSizeOf(tile))
    const previous = previewRef.current
    if (previous && previous.id === tile.id && previous.rect.x === rect.x && previous.rect.y === rect.y && previous.rect.w === rect.w && previous.rect.h === rect.h) return
    setPreview({ id: tile.id, kind: parsed.kind, rect })
  }, [minSizeOf, setPreview])

  const handleDragEnd = React.useCallback(() => {
    const current = previewRef.current
    dragMetricsRef.current = null
    setPreview(null)
    if (!current) return
    const tile = latest.current.tiles.find((candidate) => candidate.id === current.id)
    const next = tile ? commitDrag(latest.current.tiles, current.id, current.rect, latest.current.grid.cols, minSizeOf(tile)) : null
    if (next) latest.current.onLayoutChange(next)
  }, [minSizeOf, setPreview])

  const handleDragCancel = React.useCallback(() => {
    dragMetricsRef.current = null
    setPreview(null)
  }, [setPreview])

  const handleKeyboard = React.useCallback((tileId: string, key: string, resize: boolean) => {
    const { tiles: current, grid: metrics, onLayoutChange: commit } = latest.current
    const tile = current.find((candidate) => candidate.id === tileId)
    if (!tile) return false
    const minSize = minSizeOf(tile)
    const rect = keyboardRect(tile, key, resize, metrics.cols, minSize)
    if (rect) commit(placeTile(current, tile.id, rect, metrics.cols, minSize))
    return rect !== null
  }, [minSizeOf])

  // In edit mode the empty cells are drawn behind the tiles, with spare rows
  // below the layout (and below the drag target), so a moved or resized tile
  // shows where it lands.
  const layoutRows = gridRowCount(tiles)
  const guideRows = editing ? Math.max(layoutRows, preview ? preview.rect.y + preview.rect.h : 0) + GUIDE_SPARE_ROWS : 0

  return (
    <DndContext id="reports-dashboard-grid" sensors={sensors} onDragStart={handleDragStart} onDragMove={handleDragMove} onDragEnd={handleDragEnd} onDragCancel={handleDragCancel}>
      <div
        ref={containerRef}
        className="grid"
        style={{
          gridTemplateColumns: `repeat(${grid.cols}, minmax(0, 1fr))`,
          gridAutoRows: `${grid.rowHeight}px`,
          gap: `${grid.gap}px`,
        }}
        data-testid="dashboard-grid"
      >
        {guideRows > 0 ? (
          <GridGuides cols={grid.cols} rows={guideRows} active={preview !== null} target={preview?.rect ?? null} />
        ) : null}
        {tiles.map((tile) => (
          <GridCell
            key={tile.id}
            tile={tile}
            editing={editing}
            dragging={preview?.id === tile.id}
            rowHeight={grid.rowHeight}
            gap={grid.gap}
            renderTile={renderTile}
            onKeyboard={handleKeyboard}
          />
        ))}
        {preview ? (
          <div
            aria-hidden
            className="pointer-events-none relative z-30 rounded-md border-2 border-dashed border-primary bg-primary/5"
            style={{ gridColumn: `${preview.rect.x + 1} / span ${preview.rect.w}`, gridRow: `${preview.rect.y + 1} / span ${preview.rect.h}` }}
            data-testid="dashboard-tile-placeholder"
          >
            <span
              className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-md bg-foreground px-2 py-1 text-xs font-medium tabular-nums text-background shadow"
              data-testid="dashboard-tile-size"
            >
              {`${preview.rect.w} × ${preview.rect.h}`}
            </span>
          </div>
        ) : null}
      </div>
    </DndContext>
  )
}

type KeyboardHandler = (tileId: string, key: string, resize: boolean) => boolean

function TileMoveHandle({ tileId, onKeyboard }: { tileId: string; onKeyboard: KeyboardHandler }) {
  const t = useT()
  const move = useDraggable({ id: `move:${tileId}` })
  return (
    <IconButton
      ref={move.setNodeRef}
      variant="ghost"
      size="xs"
      className="cursor-grab touch-none active:cursor-grabbing"
      aria-label={t('reports.dashboards.detail.tiles.moveHandle', 'Drag to move')}
      title={t('reports.dashboard.layout.keyboardHint', 'Arrow keys move, Shift + arrow keys resize')}
      {...move.attributes}
      {...move.listeners}
      onKeyDown={(event: React.KeyboardEvent<HTMLButtonElement>) => {
        if (event.key.startsWith('Arrow') && onKeyboard(tileId, event.key, event.shiftKey)) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
        move.listeners?.onKeyDown?.(event)
      }}
    >
      <GripVertical className="size-4 text-muted-foreground" aria-hidden />
    </IconButton>
  )
}

type GridCellProps<T extends GridTile> = {
  tile: T
  editing: boolean
  dragging: boolean
  rowHeight: number
  gap: number
  renderTile: DashboardGridProps<T>['renderTile']
  onKeyboard: KeyboardHandler
}

function GridCell<T extends GridTile>({ tile, editing, dragging, rowHeight, gap, renderTile, onKeyboard }: GridCellProps<T>) {
  const t = useT()
  const resize = useDraggable({ id: `resize:${tile.id}`, disabled: !editing })

  const moveHandle = React.useMemo(
    () => (editing ? <TileMoveHandle tileId={tile.id} onKeyboard={onKeyboard} /> : null),
    [editing, onKeyboard, tile.id],
  )
  // dnd-kit re-renders every draggable on each pointer move; the tile content
  // only re-renders when the tile (its committed rect) or the page renderer changes.
  const content = React.useMemo(() => renderTile(tile, { moveHandle }), [moveHandle, renderTile, tile])

  return (
    <div
      className={dragging ? 'relative z-20 rounded-md opacity-80 ring-2 ring-primary/40' : 'relative z-10'}
      style={{
        gridColumn: `${tile.x + 1} / span ${tile.w}`,
        gridRow: `${tile.y + 1} / span ${tile.h}`,
        minHeight: `${tile.h * rowHeight + (tile.h - 1) * gap}px`,
      }}
      data-testid="dashboard-tile-cell"
      data-tile-id={tile.id}
      data-tile-size={`${tile.w}x${tile.h}`}
    >
      {content}
      {editing ? (
        <IconButton
          ref={resize.setNodeRef}
          variant="outline"
          size="sm"
          className="absolute bottom-1 right-1 cursor-nwse-resize touch-none shadow-sm"
          aria-label={t('reports.dashboards.detail.tiles.resizeHandle', 'Drag to resize')}
          title={t('reports.dashboard.layout.resizeHint', 'Drag to resize, or use the arrow keys')}
          data-testid="dashboard-tile-resize"
          {...resize.attributes}
          {...resize.listeners}
          onKeyDown={(event: React.KeyboardEvent<HTMLButtonElement>) => {
            if (event.key.startsWith('Arrow') && onKeyboard(tile.id, event.key, true)) {
              event.preventDefault()
              event.stopPropagation()
              return
            }
            resize.listeners?.onKeyDown?.(event)
          }}
        >
          <MoveDiagonal2 className="size-4" aria-hidden />
        </IconButton>
      ) : null}
    </div>
  )
}
